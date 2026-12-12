import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, encodeAbiParameters, getAddress, keccak256, parseAbi, parseAbiParameters, sha256, stringToHex, zeroAddress, zeroHash } from 'viem';
import { readERC20Source } from '../../app/actions-ui/erc20Proof.ts';
import { parseViewReceipt, prepareViewAdapter, submitViewReceipt } from '../../app/actions-ui/viewWeight.ts';
import type { SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { startProofChain } from './proofChain.ts';

test('the view receipt importer checks the program, subject and canonical block before submitting to a strict verifier fixture', async t => {
  const { client, mined, deploy, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [relayer, holder] = await client.getAddresses();
  const policy = { asset: getAddress(await deploy('TestToken')), verifier: getAddress(await deploy('JournalFixture', [], 'PackedProposal.t')),
    imageId: keccak256(stringToHex('binding test')) };
  const registry = await deploy('ERC20StorageWeightFactory');
  const calls: string[] = [];
  const transact: SubmitProof = call => {
    calls.push(call.functionName);
    return mined(client.writeContract({ ...call, account: relayer }));
  };
  const adapter = await prepareViewAdapter(reader, transact, registry, policy);
  assert.equal(await prepareViewAdapter(reader, transact, registry, policy), adapter);
  const close = await client.getBlockNumber();
  assert.deepEqual(await readERC20Source(reader, adapter, close), policy);
  const { hash } = await client.getBlock({ blockNumber: close });
  const abi = parseAbiParameters('uint256,address,address,uint256,bytes32,address,bool,uint256');
  const journal = encodeAbiParameters(abi, [31337n, adapter, policy.asset, close, hash, holder, false, 0n]);
  const file = { imageId: policy.imageId, journal, seal: stringToHex('receipt') };
  const proof = parseViewReceipt(JSON.stringify(file));
  assert.throws(() => parseViewReceipt(JSON.stringify({ ...file, seal: null })), /proven.*receipt/);
  assert.throws(() => parseViewReceipt(JSON.stringify({ ...file, journal: journal + '00' })), /256-byte journal/);
  assert.throws(() => parseViewReceipt(JSON.stringify({ ...file,
    journal: encodeAbiParameters(abi, [31337n, adapter, policy.asset, close, hash, holder, true, 0n]) })), /zero holder/);
  await mineTo(close + 2n);
  for (const wrong of [{ chainId: 1n }, { adapter: zeroAddress }, { asset: zeroAddress }, { imageId: zeroHash }, { height: close + 1n }]) {
    await assert.rejects(submitViewReceipt(reader, transact, policy, adapter, close, { ...proof, ...wrong }), /different chain, adapter/);
  }
  await assert.rejects(submitViewReceipt(reader, transact, policy, adapter, close, { ...proof, blockHash: zeroHash }), /different closing block hash/);
  assert.deepEqual(calls, ['getOrCreateView']);
  await mined(client.writeContract({ address: policy.verifier, abi: parseAbi(['function allow(bytes32)']), functionName: 'allow',
    args: [sha256(journal)], account: relayer }));
  assert.match(await submitViewReceipt(reader, transact, policy, adapter, close, proof), /0 base units/);
  await mineTo(close + 300n);
  assert.match(await submitViewReceipt(reader, transact, policy, adapter, close, proof), /0 base units/);
  assert.deepEqual(calls, ['getOrCreateView', 'submitWeight']);
});
