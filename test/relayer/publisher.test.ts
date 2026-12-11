import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { encodeFunctionData, getContract, keccak256, parseAbi, parseEventLogs, parseTransaction, zeroHash, type Address, type Hash } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { packedAbi, packBallots } from '../../app/actions-ui/packedInbox.ts';
import { createPublisher, RelayTrackError } from '../../relayer/publisher.ts';
import { RelayStore } from '../../relayer/store.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from '../integration/proofChain.ts';

async function setup(t: TestContext) {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const [payer, alice, bob] = await client.getAddresses();
  const privateKey = generatePrivateKey();
  const sponsor = privateKeyToAccount(privateKey);
  await mined(client.sendTransaction({ account: payer, to: sponsor.address, value: 10n ** 18n }));
  const asset = await deploy('NativeETHWeight');
  const graph = await deploy('Delegation');
  const factory = getContract({ address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory'), client,
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
  const create = async (delay = 1n, duration = 30n) => {
    const start = await client.getBlockNumber() + delay;
    const receipt = await mined(factory.write.createProposal([asset, graph, zeroHash, 5n, start, duration, 2], { account: payer }));
    const track = parseEventLogs({ abi: parseAbi(['event InstanceCreated(address instance)']), logs: receipt.logs })[0].args.instance;
    return { track, start, end: start + duration };
  };
  async function publishedReceipt(hash: Hash) {
    const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 50, timeout: 30_000 });
    assert.equal(receipt.transactionHash, hash);
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  const chainId = client.chain.id;
  const settings = { chainId, rpcUrl, privateKey, maxFeePerGas: 5_000_000_000n, maxGas: 400_000n, batchSize: 64, confirmations: 2 };
  const signed = async (track: Address, voter: Address, choice: 1 | 2) => ({ voter, choice,
    signature: await client.signTypedData({ account: voter, ...ballot(chainId, track, choice) }) });
  return { client, create, signed, settings, chainId, alice, bob, payer, graph, sponsor, mineTo, publishedReceipt };
}

class CrashAfterReservation extends RelayStore {
  override markSubmitted(...args: Parameters<RelayStore['markSubmitted']>) {
    super.markSubmitted(...args);
    throw Error('Simulated crash after signing');
  }
}

test('restores exact signed transaction after crash and reorg, confirming canonical record positions', async t => {
  const { client, create, signed, settings, chainId, alice, bob, sponsor, publishedReceipt } = await setup(t);
  const { track } = await create();
  const votes = await Promise.all([signed(track, alice, 2), signed(track, bob, 1)]);
  const dir = await mkdtemp(join(tmpdir(), 'democracy-relay-'));
  const file = join(dir, 'queue.sqlite');
  let store: RelayStore = new CrashAfterReservation(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = { ...settings, tracks: [track] };
  const publisher = await createPublisher(config, store);
  await publisher.checkTrack(track);
  assert.equal(publisher.address, sponsor.address);
  const { ids } = store.enqueue(chainId, track, votes, 100);
  await assert.rejects(publisher.tick(), /Simulated crash/);
  const pending = store.pending(chainId)!;
  assert.equal(keccak256(pending.raw), pending.hash);
  assert.deepEqual(pending.ids, ids);
  const tx = parseTransaction(pending.raw);
  assert.equal(tx.type, 'eip1559');
  assert.ok(tx.gas! <= settings.maxGas);
  assert.equal(tx.maxFeePerGas, settings.maxFeePerGas);
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);

  store.close();
  store = new RelayStore(file);
  const restarted = await createPublisher(config, store);
  const snapshot = await client.snapshot();
  await Promise.all([restarted.tick(), restarted.tick()]);
  const first = await publishedReceipt(pending.hash);
  await restarted.tick();
  assert.equal(store.status(ids[0])?.state, 'submitted');
  await client.revert({ id: snapshot });
  await client.mine({ blocks: 1 });
  await restarted.tick();
  const second = await publishedReceipt(pending.hash);
  assert.notEqual(first.blockHash, second.blockHash);
  await client.mine({ blocks: 1 });
  await restarted.tick();
  const contract = getContract({ address: track, abi: packedAbi, client });
  assert.equal(await contract.read.batchCount(), 1n);
  assert.equal(await contract.read.batchHash([0n]), keccak256(packBallots(votes)));
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 1);
  for (const [record, id] of ids.entries()) assert.deepEqual(store.status(id), {
    id, track, state: 'confirmed', transactionHash: pending.hash, batch: '0', record
  });
});

test('limits sponsorship to valid tracks, the inclusive voting window and the gas price cap', async t => {
  const { create, signed, settings, chainId, alice, payer, graph, mineTo, publishedReceipt } = await setup(t);
  const { track, start } = await create(6n, 0n);
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, confirmations: 1, tracks: [payer, graph, track] };
  const publisher = await createPublisher(config, store);
  const code = (expected: RelayTrackError['code']) => (e: unknown) => e instanceof RelayTrackError && e.code === expected;
  await assert.rejects(publisher.checkTrack(alice), code('not_allowed'));
  await assert.rejects(publisher.checkTrack(payer), code('not_packed'));
  await assert.rejects(publisher.checkTrack(graph), code('not_packed'));
  await assert.rejects(publisher.checkTrack(track), code('not_open'));
  await assert.rejects(createPublisher({ ...config, chainId: chainId + 1 }, store), /chain ID/);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 2)], 10);
  await mineTo(start - 1n);
  await publisher.checkTrack(track);
  const capped = await createPublisher({ ...config, maxFeePerGas: 1n }, store);
  await capped.tick();
  assert.equal(store.status(ids[0])?.state, 'queued');
  // A bad allowlisted track must not starve a publishable track.
  const invalid = store.enqueue(chainId, graph, [await signed(graph, alice, 1)], 10).ids[0];
  await publisher.tick();
  assert.equal(store.status(ids[0])?.state, 'submitted');
  assert.equal(store.status(invalid)?.state, 'queued');
  const receipt = await publishedReceipt(store.pending(chainId)!.hash);
  assert.equal(receipt.blockNumber, start);
  await assert.rejects(publisher.checkTrack(track), code('closed'));
  const closure = store.enqueue(chainId, track, [await signed(track, alice, 1)], 10).ids[0];
  const restricted = await createPublisher({ ...config, tracks: [track] }, store);
  assert.equal(store.status(invalid)?.state, 'failed');
  await restricted.tick();
  assert.equal(store.status(closure)?.state, 'expired');
  assert.equal(store.status(ids[0])?.state, 'confirmed');
});

test('withdrawn sponsorship stops rebroadcast while honoring an already mined batch', async t => {
  const { create, signed, settings, chainId, alice, publishedReceipt } = await setup(t);
  const { track } = await create();
  for (const accepted of [true, false]) {
    const store = accepted ? new RelayStore(':memory:') : new CrashAfterReservation(':memory:');
    t.after(() => store.close());
    const config = { ...settings, confirmations: 1, tracks: [track] };
    const initial = await createPublisher(config, store);
    const { ids } = store.enqueue(chainId, track, [await signed(track, alice, accepted ? 1 : 2)], 10);
    if (accepted) {
      await initial.tick();
      await publishedReceipt(store.pending(chainId)!.hash);
    } else {
      await assert.rejects(initial.tick(), /Simulated crash/);
    }
    const withdrawn = await createPublisher({ ...config, tracks: [] }, store);
    await withdrawn.tick();
    assert.equal(store.status(ids[0])?.state, accepted ? 'confirmed' : 'failed');
  }
});

test('shrinks oversized batches and alternates between tracks with queued ballots', async t => {
  const { client, create, signed, settings, chainId, alice, bob, sponsor, publishedReceipt } = await setup(t);
  const tracks = [(await create()).track, (await create()).track];
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const limits: bigint[] = [];
  for (const track of tracks) {
    const votes = await Promise.all([signed(track, alice, 1), signed(track, alice, 2), signed(track, bob, 1)]);
    const estimate = async (count: number) => client.estimateGas({ account: sponsor.address, to: track, blockTag: 'pending',
      data: encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [packBallots(votes.slice(0, count))] }) });
    const one = await estimate(1);
    assert.ok(await estimate(2) > one + 100n);
    limits.push(one);
    store.enqueue(chainId, track, votes, 10);
  }
  const maxGas = limits.reduce((a, b) => a > b ? a : b) + 100n;
  const publisher = await createPublisher({ ...settings, tracks, maxGas, confirmations: 1 }, store);
  for (const track of tracks) {
    await publisher.tick();
    const pending = store.pending(chainId)!;
    assert.equal(pending.track, track);
    assert.equal(pending.ids.length, 1);
    assert.ok(parseTransaction(pending.raw).gas! <= maxGas);
    await publishedReceipt(pending.hash);
  }
});
