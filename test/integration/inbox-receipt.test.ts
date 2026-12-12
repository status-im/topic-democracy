import assert from 'node:assert/strict';
import test from 'node:test';
import {
  concatHex, createPublicClient, custom, encodeAbiParameters, getContract, keccak256, parseAbi,
  parseEventLogs, toHex, zeroAddress, zeroHash
} from 'viem';
import type { Address, Hash, RpcLog } from 'viem';
import { findBallotReceipt, packedAbi, packBallots, publishedBatch } from '../../app/actions-ui/packedInbox.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from './proofChain.ts';

test('an imported signed ballot finds its committed batch without a sponsor position and can be resubmitted when missing', async t => {
  const { client, deploy, mined, mineTo } = await startProofChain(t);
  const [payer, alice, bob] = await client.getAddresses();
  const event = parseAbi(['event InstanceCreated(address instance)']);
  const created = async (tx: Promise<Hash>) => parseEventLogs({ abi: event, logs: (await mined(tx)).logs })[0].args.instance;
  const df = getContract({ address: await deploy('DelegationFactory', [await deploy('Delegation')]), client,
    abi: parseAbi(['function createDelegation(address) returns (address)']) });
  const network = await created(df.write.createDelegation([zeroAddress], { account: payer }));
  const factory = getContract({ address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory'), client,
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
  const asset = await deploy('NativeETHWeight');
  const start = await client.getBlockNumber() + 1n;
  const proposal = await created(factory.write.createProposal([asset, network, zeroHash, 5n, start, 20n, 2], { account: payer }));
  const track = getContract({ address: proposal, abi: packedAbi, client });
  const signed = async (voter: Address, choice: 1 | 2) => ({ voter, choice,
    signature: await client.signTypedData({ account: voter, ...ballot(client.chain.id, proposal, choice) }) });
  const [a, b, absent] = await Promise.all([signed(alice, 1), signed(bob, 2), signed(bob, 1)]);
  const body = packBallots([a, b]), absentRecord = packBallots([absent]);
  const submit = (records: Hash) => mined(track.write.submitBallots([records], { account: payer }));
  // This published body contains the target signature and choice at offset 1, across two records.
  await submit(concatHex(['0xff', absentRecord, toHex(0, { size: 65 })]));
  const inclusion = await submit(body);
  await mineTo(start + 6n);

  function source(transform: (logs: RpcLog[], from: bigint, to: bigint) => Promise<RpcLog[]> | RpcLog[] = logs => logs) {
    return createPublicClient({ cacheTime: 0, transport: custom({ request: async ({ method, params }) => {
      if (method === 'eth_getLogs') {
        const logs = await client.request({ method, params });
        return transform(logs, BigInt(params[0].fromBlock), BigInt(params[0].toBlock));
      }
      return client.transport.request({ method, params });
    } }, { retryCount: 0 }) });
  }
  const reader = source();
  const found = await findBallotReceipt(reader, proposal, b);
  assert.equal(found.match?.batch, 1n);
  assert.equal(found.match?.record, 1);
  assert.equal(found.match?.blockNumber, inclusion.blockNumber);
  assert.equal(found.asOf, await client.getBlockNumber());
  assert.ok(found.asOf > inclusion.blockNumber);
  assert.equal((await findBallotReceipt(reader, proposal, b, 1n)).match?.blockNumber, inclusion.blockNumber);
  assert.equal((await findBallotReceipt(reader, proposal, b, 0n)).match, undefined);
  assert.equal(await publishedBatch(reader, proposal, 1n), body);
  assert.equal((await findBallotReceipt(reader, proposal, absent)).match, undefined);

  let limitReached = false;
  const limited = source((logs, from, to) => {
    if (to - from > 1n) { limitReached = true; throw Error('Provider block range too large'); }
    return [...logs, ...logs];
  });
  assert.equal((await findBallotReceipt(limited, proposal, absent)).match, undefined);
  assert.equal(limitReached, true);
  await assert.rejects(findBallotReceipt(source(logs => logs.slice(0, 1)), proposal, absent), /incomplete or inconsistent inbox/);
  // A self-consistent replacement event body still must match the canonical indexed commitment.
  const falseEvent = source(logs => logs.map(log => {
    const [topic, index] = log.topics;
    assert.ok(topic && index);
    return { ...log, data: encodeAbiParameters([{ type: 'bytes' }], [absentRecord]), topics: [topic, index, keccak256(absentRecord)] };
  }));
  await assert.rejects(findBallotReceipt(falseEvent, proposal, absent), /incomplete or inconsistent inbox/);

  const staleBlock = source(logs => logs.map(log => ({ ...log, blockHash: zeroHash })));
  await assert.rejects(findBallotReceipt(staleBlock, proposal, b), /incomplete or inconsistent inbox/);

  const snap = await client.snapshot();
  await client.mine({ blocks: 1 });
  const reorganized = source(async logs => {
    await client.revert({ id: snap });
    await mined(client.sendTransaction({ account: payer, to: alice, value: 1n }));
    return logs;
  });
  await assert.rejects(findBallotReceipt(reorganized, proposal, a), /chain reorganized/);
  await submit(absentRecord);
  const forced = await findBallotReceipt(reader, proposal, absent);
  assert.equal(forced.match?.batch, 2n);
  assert.equal(forced.match?.record, 0);
});
