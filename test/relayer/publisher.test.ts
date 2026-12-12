import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { encodeFunctionData, getContract, keccak256, parseAbi, parseEventLogs, parseTransaction, toHex, zeroHash, type Address, type Hash } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { packedAbi, packBallots } from '../../app/actions-ui/packedInbox.ts';
import { createPublisher, RelayTrackError } from '../../relayer/publisher.ts';
import { RelayStore } from '../../relayer/store.ts';
import { ballot, type Choice } from '../../utils/signedVote.ts';
import { useLegacyTrack } from '../integration/legacyTrack.ts';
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
  async function publishedReplacement(store: RelayStore) {
    const hash = keccak256(store.pending(chainId)!.variants[0]);
    await publishedReceipt(hash);
    return client.getTransaction({ hash });
  }
  const chainId = client.chain.id;
  const settings = { chainId, rpcUrl, privateKey, maxFeePerGas: 5_000_000_000n, maxGas: 400_000n, batchSize: 64, confirmations: 2 };
  const signed = async (track: Address, voter: Address, choice: Choice) => ({ voter, choice,
    signature: await client.signTypedData({ account: voter, ...ballot(chainId, track, choice) }) });
  return { client, create, signed, settings, chainId, alice, bob, payer, graph, sponsor, mineTo, publishedReceipt, publishedReplacement };
}

class CrashAfterReservation extends RelayStore {
  override markSubmitted(...args: Parameters<RelayStore['markSubmitted']>) {
    super.markSubmitted(...args);
    throw Error('Simulated crash after signing');
  }
}

test('a queued blank on a legacy fork cannot block the next compatible ballot', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, batchSize: 1, tracks: [track] }, store);
  await publisher.checkTrack(track, true);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 2)], 10);
  const legacy = useLegacyTrack(t);
  await publisher.tick();
  assert.deepEqual(store.pending(chainId)?.ids, [ids[1]]);
  assert.equal(store.status(ids[0])?.state, 'queued');
  await publishedReceipt(store.pending(chainId)!.hash);
  await client.mine({ blocks: 1 });
  legacy.restore();
  await publisher.tick();
  assert.equal(store.status(ids[1])?.state, 'confirmed');
  assert.deepEqual(store.pending(chainId)?.ids, [ids[0]]);
});

test('recovery never rebroadcasts a blank on a legacy fork', async t => {
  const { client, create, signed, settings, chainId, alice, sponsor } = await setup(t);
  const { track } = await create();
  const store = new CrashAfterReservation(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track] }, store);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 4)], 10);
  await assert.rejects(publisher.tick(), /Simulated crash/);
  useLegacyTrack(t);
  await publisher.tick();
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);
  assert.equal(store.status(ids[0])?.state, 'failed');
  assert.equal(store.pending(chainId), undefined);
});

test('discarding an unmined blank cannot spend the reused nonce in a second reorg', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1 }, store);
  const first = await client.snapshot();
  const [blank] = store.enqueue(chainId, track, [await signed(track, alice, 4)], 2).ids;
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  assert.equal(store.status(blank)?.state, 'confirmed');

  await client.revert({ id: first });
  const second = await client.snapshot();
  const legacy = useLegacyTrack(t);
  await client.mine({ blocks: 1 });
  await publisher.tick();
  const [reject] = store.enqueue(chainId, track, [await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  const publication = store.pending(chainId)!;
  assert.equal(parseTransaction(publication.raw).nonce, 0);
  await publishedReceipt(publication.hash);
  await publisher.tick();
  assert.equal(store.status(reject)?.state, 'confirmed');

  await client.revert({ id: second });
  await client.setNextBlockTimestamp({ timestamp: (await client.getBlock()).timestamp + 100n });
  await client.mine({ blocks: 1 });
  await publisher.tick();
  const receipt = await publishedReceipt(publication.hash);
  const replayed = await client.getBlock({ blockHash: receipt.blockHash });
  assert.deepEqual(replayed.transactions, [publication.hash]);
  await publisher.tick();
  assert.equal(store.status(reject)?.state, 'confirmed');
  legacy.restore();
});

test('a restored blank receipt prevents duplicate spending and frees a displaced vote for the next nonce', async t => {
  const { client, create, signed, settings, chainId, alice, bob, sponsor, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  const first = await client.snapshot();
  const [blank] = store.enqueue(chainId, track, [await signed(track, alice, 4)], 2).ids;
  await publisher.tick();
  const original = store.pending(chainId)!;
  await publishedReceipt(original.hash);
  await publisher.tick();
  await client.revert({ id: first });
  const second = await client.snapshot();
  const legacy = useLegacyTrack(t);
  await client.mine({ blocks: 1 });
  await publisher.tick();
  const [reject] = store.enqueue(chainId, track, [await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();

  await client.revert({ id: second });
  legacy.restore();
  await publishedReceipt(await client.sendRawTransaction({ serializedTransaction: original.raw }));
  const restarted = await createPublisher(config, store);
  await restarted.tick(); // Release the displaced vote.
  await restarted.tick(); // Confirm the original blank and publish the displaced vote.
  await publishedReceipt(store.pending(chainId)!.hash);
  await restarted.tick();
  assert.equal(store.status(blank)?.transactionHash, original.hash);
  assert.equal(store.status(blank)?.batch, '0');
  assert.equal(store.status(reject)?.state, 'confirmed');
  assert.equal(store.status(reject)?.batch, '1');
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 2);
});

test('a blank nonce repair leaves gas for the next first write and can itself be orphaned', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt, publishedReplacement } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1, batchSize: 1 }, store);
  const first = await client.snapshot();
  const [blank, reject] = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  const original = store.pending(chainId)!;
  await publishedReceipt(original.hash);
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  await client.revert({ id: first });
  const second = await client.snapshot();
  const legacy = useLegacyTrack(t);
  await client.mine({ blocks: 1 });
  await publisher.tick();
  await publishedReceipt(keccak256(store.pending(chainId)!.repair!));
  await publisher.tick();
  await publisher.tick();
  await publishedReplacement(store);
  await publisher.tick();
  assert.equal(store.status(blank)?.state, 'failed');
  assert.equal(store.status(reject)?.state, 'confirmed');
  assert.equal(store.status(reject)?.batch, '0');
  await client.revert({ id: second });
  legacy.restore();
  await client.mine({ blocks: 1 });
  await publisher.tick();
  await publishedReceipt(original.hash);
  await publisher.tick();
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  assert.equal(store.status(blank)?.transactionHash, original.hash);
  assert.equal(store.status(blank)?.state, 'confirmed');
  assert.equal(store.status(reject)?.batch, '1');
});

test('a zero-tip ballot and its compatible replacement confirm without raising the tip', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt, publishedReplacement } = await setup(t);
  const { track } = await create();
  const snapshot = await client.snapshot();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1,
    maxFeePerGas: (await client.getBlock()).baseFeePerGas! }, store);
  const [blank, reject] = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  assert.equal(store.status(blank)?.state, 'confirmed');
  await client.revert({ id: snapshot });
  await client.mine({ blocks: 1 });
  useLegacyTrack(t);
  await publisher.tick();
  const replacement = await publishedReplacement(store);
  assert.equal(replacement.maxPriorityFeePerGas, 0n);
  await publisher.tick();
  assert.equal(store.status(reject)?.state, 'confirmed');
});

test('a second fork can require more gas than a saved replacement and still restore its earlier receipt', async t => {
  const { client, create, signed, settings, chainId, alice, bob, payer, publishedReceipt } = await setup(t);
  const { track } = await create();
  const empty = await client.snapshot();
  const populate = async () => publishedReceipt(await client.writeContract({ address: track, abi: packedAbi,
    functionName: 'submitBallots', args: [packBallots([await signed(track, payer, 2)])], account: payer }));
  await populate();
  const used = await client.snapshot();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  const [, reject] = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  await client.revert({ id: used });
  useLegacyTrack(t);
  await client.mine({ blocks: 1 });
  await publisher.tick();
  const saved = store.pending(chainId)!.variants[0];
  await publishedReceipt(keccak256(saved));
  await publisher.tick();
  assert.equal(store.status(reject)?.batch, '1');

  await client.revert({ id: empty });
  const fork = await client.snapshot();
  await client.mine({ blocks: 3 });
  await publisher.tick();
  const resized = store.pending(chainId)!.variants[0];
  assert.ok(parseTransaction(resized).gas! > parseTransaction(saved).gas!);
  await publishedReceipt(keccak256(resized));
  await publisher.tick();
  assert.equal(store.status(reject)?.batch, '0');

  await client.revert({ id: fork });
  await populate();
  await publishedReceipt(await client.sendRawTransaction({ serializedTransaction: saved }));
  const restarted = await createPublisher(config, store);
  await restarted.tick();
  assert.equal(store.status(reject)?.transactionHash, keccak256(saved));
  assert.equal(store.status(reject)?.batch, '1');
});

test('a compatible replacement estimates gas against the new empty inbox', async t => {
  const { client, create, signed, settings, chainId, alice, bob, payer, sponsor, publishedReceipt, publishedReplacement } = await setup(t);
  const { track } = await create();
  const snapshot = await client.snapshot();
  await publishedReceipt(await client.writeContract({ address: track, abi: packedAbi, functionName: 'submitBallots',
    args: [packBallots([await signed(track, payer, 2)])], account: payer }));
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  const [blank, reject] = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  const original = store.pending(chainId)!;
  await publishedReceipt(original.hash);
  await publisher.tick();
  await client.revert({ id: snapshot });
  await client.mine({ blocks: 2 });
  useLegacyTrack(t);
  // The previous estimate covered an additional batch, not the first write to an empty inbox.
  const capped = await createPublisher({ ...config, maxGas: parseTransaction(original.raw).gas! }, store);
  await capped.tick();
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);
  await publisher.tick();
  const replacement = await publishedReplacement(store);
  assert.ok(replacement.gas > parseTransaction(original.raw).gas! && replacement.gas <= settings.maxGas);
  await publisher.tick();
  assert.equal(store.status(blank)?.state, 'failed');
  assert.equal(store.status(reject)?.state, 'confirmed');
  assert.equal(store.status(reject)?.transactionHash, replacement.hash);
});

test('a replacement waits for the recreated track to open', async t => {
  const { client, create, signed, settings, chainId, alice, bob, sponsor, mineTo, publishedReceipt, publishedReplacement } = await setup(t);
  const snapshot = await client.snapshot();
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1 }, store);
  const [, reject] = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 2).ids;
  await publisher.tick();
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  await client.revert({ id: snapshot });
  const later = await create(10n);
  assert.equal(later.track, track);
  useLegacyTrack(t);
  await publisher.tick();
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);
  await mineTo(later.start - 1n);
  await publisher.tick();
  await publishedReplacement(store);
  await publisher.tick();
  assert.equal(store.status(reject)?.state, 'confirmed');
});

test('an orphaned mixed batch preserves the next nonce and both possible receipt positions', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt, publishedReplacement } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  const approval = await signed(track, bob, 2);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 4), approval], 10);
  const snapshot = await client.snapshot();
  await publisher.tick();
  const original = store.pending(chainId)!;
  await publishedReceipt(original.hash);
  const [later] = store.enqueue(chainId, track, [await signed(track, alice, 1)], 10).ids;
  await publisher.tick();
  const next = store.pending(chainId)!;
  await publishedReceipt(next.hash);
  await publisher.tick();
  assert.equal(store.status(ids[1])?.record, 1);

  await client.revert({ id: snapshot });
  const fork = await client.snapshot();
  await client.mine({ blocks: 1 });
  const legacy = useLegacyTrack(t);
  await publisher.tick();
  const replacement = await publishedReplacement(store);
  assert.equal(replacement.to?.toLowerCase(), track.toLowerCase());
  assert.equal(replacement.input, encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots',
    args: [packBallots([approval])] }));
  assert.equal(replacement.nonce, parseTransaction(original.raw).nonce);
  assert.notEqual(replacement.hash, original.hash);
  const restarted = await createPublisher(config, store);
  await restarted.tick();
  assert.equal(store.status(ids[0])?.state, 'failed');
  assert.equal(store.status(ids[1])?.transactionHash, replacement.hash);
  assert.equal(store.status(ids[1])?.record, 0);
  await restarted.tick();
  await publishedReceipt(next.hash);
  await restarted.tick();
  assert.equal(store.status(later)?.state, 'confirmed');

  // A second reorg brings the original mixed transaction back at the same nonce.
  legacy.restore();
  await client.revert({ id: fork });
  await client.sendRawTransaction({ serializedTransaction: original.raw });
  await publishedReceipt(original.hash);
  await restarted.tick();
  assert.equal(store.status(ids[0])?.state, 'confirmed');
  assert.equal(store.status(ids[1])?.transactionHash, original.hash);
  assert.equal(store.status(ids[1])?.record, 1);
});

test('an incompatible queued blank releases its slot on a finalized legacy fork', async t => {
  const { client, create, signed, settings, chainId, alice, bob } = await setup(t);
  const { track } = await create(1n, 500n);
  const other = await create(1n, 500n);
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track, other.track] }, store);
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 4)], 1).ids;
  useLegacyTrack(t);
  await client.mine({ blocks: 100 });
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'failed');
  store.enqueue(chainId, other.track, [await signed(other.track, bob, 1)], 1);
});

for (const pending of [true, false]) test(`finalized blanks release capacity behind a blocked ${pending ? 'nonce' : 'queue head'}`, async t => {
  const { client, create, signed, settings, chainId, alice, bob } = await setup(t);
  const { track } = await create(1n, 500n);
  const other = await create(1n, 500n);
  const store = pending ? new CrashAfterReservation(':memory:') : new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track, other.track], batchSize: 1 };
  const [first] = store.enqueue(chainId, track, [await signed(track, alice, 1)], 2).ids;
  if (pending) await assert.rejects((await createPublisher(config, store)).tick(), /Simulated crash/);
  const target = pending ? other.track : track;
  const [blank] = store.enqueue(chainId, target, [await signed(target, bob, 4)], 2).ids;
  const capped = await createPublisher({ ...config, maxFeePerGas: 1n }, store);
  useLegacyTrack(t);
  await client.mine({ blocks: 100 });
  await capped.tick();
  assert.equal(store.status(blank)?.state, 'failed');
  assert.equal(store.status(first)?.state, pending ? 'submitted' : 'queued');
  store.enqueue(chainId, other.track, [await signed(other.track, alice, 2)], 2);
});

test('a mined batch on a legacy fork confirms only supported choices at the original record positions', async t => {
  const { client, create, signed, settings, chainId, alice, bob, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track] }, store);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 4), await signed(track, bob, 1)], 10);
  await publisher.tick();
  const receipt = await publishedReceipt(store.pending(chainId)!.hash);
  await client.mine({ blocks: 1 });
  const legacy = useLegacyTrack(t);
  await publisher.tick();
  assert.equal(store.status(ids[0])?.state, 'failed');
  assert.match(store.status(ids[0])!.error!, /blank/);
  assert.equal(store.status(ids[1])?.state, 'confirmed');
  assert.equal(store.status(ids[1])?.record, 1);
  assert.deepEqual(legacy.probes, [toHex(receipt.blockNumber)]);
  store.reopenAnchor(chainId, receipt.blockHash, [track]);
  assert.deepEqual(store.pending(chainId)?.ids, ids);
});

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
  for (const limits of [{ maxGas: tx.gas! - 1n }, { maxFeePerGas: tx.maxFeePerGas! - 1n }]) {
    const capped = await createPublisher({ ...config, ...limits }, store);
    await capped.tick();
    assert.equal(store.pending(chainId)?.raw, pending.raw);
    assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);
  }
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

  const beforeConfirmation = await client.snapshot();
  const laterId = store.enqueue(chainId, track, [await signed(track, bob, 2)], 100).ids[0];
  await restarted.tick();
  const later = store.pending(chainId)!;
  await publishedReceipt(later.hash);
  await client.mine({ blocks: 1 });
  await restarted.tick();
  assert.equal(store.status(laterId)?.state, 'confirmed');
  store.close();
  store = new RelayStore(file);
  const afterConfirmation = await createPublisher(config, store);
  await client.revert({ id: beforeConfirmation });
  await afterConfirmation.tick();
  assert.equal(store.status(laterId)?.state, 'submitted');
  assert.equal(store.pending(chainId)?.raw, later.raw);
  await publishedReceipt(later.hash);
  await client.mine({ blocks: 1 });
  await afterConfirmation.tick();
  assert.equal(store.status(laterId)?.state, 'confirmed');
  assert.equal(await contract.read.batchCount(), 2n);
});

for (const legacy of [false, true]) test(`a reorg restores expired ballots after restart ${legacy ? 'without' : 'with'} an admission height`, async t => {
  const { client, create, signed, settings, chainId, alice, mineTo, publishedReceipt } = await setup(t);
  const { track, end } = await create(1n, 4n);
  const dir = await mkdtemp(join(tmpdir(), 'democracy-expiry-'));
  const file = join(dir, 'queue.sqlite');
  let store = new RelayStore(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = { ...settings, tracks: [track], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  await mineTo(end - 1n);
  if (!legacy) await publisher.checkTrack(track);
  const vote = await signed(track, alice, 2);
  const [id] = store.enqueue(chainId, track, [vote], 1, 1).ids;
  const snapshot = await client.snapshot();
  await client.mine({ blocks: 1 });
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'expired');
  assert.equal(store.pending(chainId), undefined);

  store.close();
  store = new RelayStore(file);
  await client.revert({ id: snapshot });
  const restarted = await createPublisher(config, store);
  await restarted.tick();
  assert.equal(store.status(id)?.state, 'submitted');
  const pending = store.pending(chainId)!;
  assert.deepEqual(pending.ids, [id]);
  assert.equal((await publishedReceipt(pending.hash)).blockNumber, end);
  await restarted.tick();
  assert.equal(store.status(id)?.state, 'confirmed');
  assert.deepEqual(store.enqueue(chainId, track, [vote], 1, 1).ids, [id]);
  await restarted.tick();
  assert.equal(store.status(id)?.state, 'confirmed');
  assert.equal(await getContract({ address: track, abi: packedAbi, client }).read.batchCount(), 1n);
});

test('a reopened voting window restores queued work without disturbing a stalled sponsor nonce', async t => {
  const { client, create, signed, settings, chainId, alice, mineTo } = await setup(t);
  const active = await create();
  const { track, end } = await create(1n, 4n);
  const store = new CrashAfterReservation(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [active.track, track], confirmations: 2 };
  const publisher = await createPublisher(config, store);
  store.enqueue(chainId, active.track, [await signed(active.track, alice, 1)], 2);
  await assert.rejects(publisher.tick(), /Simulated crash/);
  const pending = store.pending(chainId)!;
  const capped = await createPublisher({ ...config, maxGas: 1n }, store);
  await mineTo(end - 1n);
  await capped.checkTrack(track);
  const vote = await signed(track, alice, 2);
  const [id] = store.enqueue(chainId, track, [vote], 2, 1).ids;
  const snapshot = await client.snapshot();
  await client.mine({ blocks: 1 });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'queued');
  await client.mine({ blocks: 1 });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'expired');

  await client.revert({ id: snapshot });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'queued');
  await capped.checkTrack(track);
  assert.deepEqual(store.enqueue(chainId, track, [vote], 2, 1).ids, [id]);
  assert.deepEqual(store.next(chainId, track, 2).map(row => row.id), [id]);
  assert.deepEqual(store.pending(chainId), pending);
});

test('reuses the mined sponsor nonce after a pending publication expires and leaves the pool', async t => {
  const { client, create, signed, settings, chainId, alice, sponsor, publishedReceipt } = await setup(t);
  const { track: short, end } = await create(1n, 4n);
  const { track: longer } = await create(1n, 30n);
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [short, longer], confirmations: 1 };
  const publisher = await createPublisher(config, store);
  store.enqueue(chainId, short, [await signed(short, alice, 1)], 10);
  const [next] = store.enqueue(chainId, longer, [await signed(longer, alice, 2)], 10).ids;
  await client.setAutomine(false);
  await publisher.tick();
  const original = store.pending(chainId)!;
  // A pending transaction above the block gas limit remains in Anvil's pool as the window closes.
  await client.setBlockGasLimit({ gasLimit: 50_000n });
  await client.mine({ blocks: Number(end - await client.getBlockNumber()) });
  const restarted = await createPublisher(config, store);
  await restarted.tick();
  assert.equal(store.pending(chainId)?.hash, original.hash);
  assert.equal(store.status(next)?.state, 'queued');
  await client.dropTransaction({ hash: original.hash });
  await client.setBlockGasLimit({ gasLimit: 30_000_000n });
  await client.setAutomine(true);
  await restarted.tick();
  const later = store.pending(chainId)!;
  assert.equal(parseTransaction(later.raw).nonce, parseTransaction(original.raw).nonce);
  await publishedReceipt(later.hash);
  await restarted.tick();
  assert.equal(store.status(next)?.state, 'confirmed');
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 1);
});

test('an RPC without finality only rechecks new inclusions on a healthy chain extension', async t => {
  const { client, create, signed, settings, chainId, alice, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const fetchRpc = globalThis.fetch;
  const checkedBlocks: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rpc = typeof init?.body === 'string' && JSON.parse(init.body);
    if (rpc?.method === 'eth_getBlockByNumber') {
      checkedBlocks.push(rpc.params[0]);
      if (rpc.params[0] === 'finalized') return Response.json({ jsonrpc: '2.0', id: rpc.id,
        error: { code: -32602, message: 'Unknown block tag.' } });
    }
    return fetchRpc(url, init);
  });
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1 }, store);
  const snapshot = await client.snapshot();
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 10).ids;
  await publisher.tick();
  const original = store.pending(chainId)!;
  const receipt = await publishedReceipt(original.hash);
  await publisher.tick();
  await publisher.tick();
  await client.mine({ blocks: 1 });
  checkedBlocks.length = 0;
  await publisher.tick();
  assert.ok(checkedBlocks.includes('finalized'));
  assert.ok(!checkedBlocks.includes('0x' + receipt.blockNumber.toString(16)));
  assert.deepEqual(store.anchors(chainId), [{ number: receipt.blockNumber, hash: receipt.blockHash }]);
  await client.revert({ id: snapshot });
  await client.mine({ blocks: 3 });
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'submitted');
  await publishedReceipt(original.hash);
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'confirmed');
});

test('a confirmed pair lost to a reorg can recover the later ballot after the first track closes', async t => {
  const { client, create, signed, settings, chainId, alice, sponsor, mineTo, publishedReceipt } = await setup(t);
  const { track: short, end } = await create(1n, 5n), { track: longer } = await create(1n, 40n);
  const dir = await mkdtemp(join(tmpdir(), 'democracy-reorg-'));
  const file = join(dir, 'queue.sqlite');
  let store = new RelayStore(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = { ...settings, tracks: [short, longer], confirmations: 1 };
  let publisher = await createPublisher(config, store);
  const ids: Hash[] = [];
  for (const track of config.tracks) ids.push(store.enqueue(chainId, track, [await signed(track, alice, 2)], 10).ids[0]);
  const snapshot = await client.snapshot();
  await publisher.tick();
  const first = store.pending(chainId)!;
  await publishedReceipt(first.hash);
  await publisher.tick();
  const second = store.pending(chainId)!;
  await publishedReceipt(second.hash);
  await publisher.tick();
  for (const id of ids) assert.equal(store.status(id)?.state, 'confirmed');

  await client.revert({ id: snapshot });
  await mineTo(end + 1n);
  const beforeRepair = await client.snapshot();
  await publisher.tick();
  const repair = store.pending(chainId)!.repair!;
  const tx = parseTransaction(repair);
  assert.equal(tx.nonce, parseTransaction(first.raw).nonce);
  assert.equal(tx.to?.toLowerCase(), sponsor.address.toLowerCase());
  assert.equal(tx.gas, 21_000n);
  assert.equal(tx.value ?? 0n, 0n);
  assert.ok(tx.maxFeePerGas! <= config.maxFeePerGas);
  await publishedReceipt(keccak256(repair));

  store.close();
  store = new RelayStore(file);
  await client.revert({ id: beforeRepair });
  const capped = await createPublisher({ ...config, maxFeePerGas: tx.maxFeePerGas! - 1n }, store);
  await capped.tick();
  assert.equal(store.pending(chainId)?.repair, repair);
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 0);
  publisher = await createPublisher(config, store);
  await publisher.tick();
  await publishedReceipt(keccak256(repair));
  await publisher.tick();
  assert.equal(store.status(ids[0])?.state, 'failed');
  assert.equal(store.pending(chainId)?.raw, second.raw);
  await publisher.tick();
  await publishedReceipt(second.hash);
  await publisher.tick();
  assert.equal(store.status(ids[1])?.state, 'confirmed');
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 2);
  await client.mine({ blocks: 100 });
  await publisher.tick();
  assert.deepEqual(store.anchors(chainId), []);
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

test('an orphaned track releases queued capacity after confirmation across a restart', async t => {
  const { client, create, signed, settings, chainId, alice, bob, mineTo } = await setup(t);
  const active = await create(1n, 80n);
  const beforeCreation = await client.snapshot();
  const { track, end } = await create(1n, 5n);
  const dir = await mkdtemp(join(tmpdir(), 'democracy-queue-reorg-'));
  const file = join(dir, 'queue.sqlite');
  let store = new RelayStore(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const config = { ...settings, tracks: [track, active.track], confirmations: 3 };
  const publisher = await createPublisher(config, store);
  await publisher.checkTrack(track);
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 1).ids;
  await client.revert({ id: beforeCreation });
  await mineTo(end + 10n);
  await publisher.tick();
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'queued');
  await client.mine({ blocks: 1 });
  await publisher.tick();
  const vote = await signed(active.track, bob, 2);
  assert.throws(() => store.enqueue(chainId, active.track, [vote], 1), /queue is full/);

  store.close();
  store = new RelayStore(file);
  const restarted = await createPublisher(config, store);
  await client.mine({ blocks: 1 });
  await restarted.tick();
  assert.equal(store.status(id)?.state, 'failed');
  assert.match(store.status(id)?.error ?? '', /absent/);
  assert.equal(store.pending(chainId), undefined);
  const [next] = store.enqueue(chainId, active.track, [vote], 1).ids;
  await restarted.tick();
  assert.equal(store.status(next)?.state, 'submitted');
});

for (const state of ['queued', 'submitted']) test(`a lagging RPC cannot discard a ${state} ballot after a restart`, async t => {
  const { client, create, signed, settings, chainId, alice, publishedReceipt } = await setup(t);
  const { track } = await create();
  const admittedAt = await client.getBlockNumber();
  const config = { ...settings, tracks: [track], confirmations: 3 };
  const dir = await mkdtemp(join(tmpdir(), 'democracy-queue-lag-'));
  const file = join(dir, 'queue.sqlite');
  let store: RelayStore = new CrashAfterReservation(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const publisher = await createPublisher(config, store);
  await publisher.checkTrack(track);
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 1).ids;
  if (state === 'submitted') await assert.rejects(publisher.tick(), /Simulated crash/);
  const reserved = store.pending(chainId);
  store.close();
  store = new RelayStore(file);
  const restarted = await createPublisher(config, store);

  // A replica is catching up on the same chain. All three heads precede deployment.
  const fetchRpc = globalThis.fetch;
  let head = admittedAt - 3n;
  const rpc = t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string') {
      const request = JSON.parse(init.body);
      if (request.method === 'eth_getBlockByNumber' && request.params[0] === 'latest') {
        request.params[0] = toHex(head);
        return fetchRpc(url, { ...init, body: JSON.stringify(request) });
      }
    }
    return fetchRpc(url, init);
  });
  for (; head < admittedAt; ++head) await restarted.tick();
  rpc.mock.restore();
  assert.equal(store.status(id)?.state, state);
  assert.deepEqual(store.pending(chainId), reserved);
  assert.equal(store.missingTrack(chainId, track), undefined);
  await restarted.tick();
  if (reserved) assert.deepEqual(store.pending(chainId), reserved);
  await publishedReceipt(store.pending(chainId)!.hash);
  await client.mine({ blocks: 2 });
  await restarted.tick();
  assert.equal(store.status(id)?.state, 'confirmed');
  assert.equal(await getContract({ address: track, abi: packedAbi, client }).read.batchCount(), 1n);
});

test('signed and queued ballots share the same confirmed track absence across restarts', async t => {
  const { client, create, signed, settings, chainId, alice, bob } = await setup(t);
  const beforeCreation = await client.snapshot();
  const { track } = await create();
  const store = new CrashAfterReservation(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [track], confirmations: 3 };
  const publisher = await createPublisher(config, store);
  await publisher.checkTrack(track);
  const [first] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 2).ids;
  await assert.rejects(publisher.tick(), /Simulated crash/);
  const reserved = store.pending(chainId);
  const [second] = store.enqueue(chainId, track, [await signed(track, bob, 1)], 2).ids;
  await client.revert({ id: beforeCreation });
  await client.mine({ blocks: 1 });
  await publisher.tick();
  await publisher.tick();
  const restarted = await createPublisher(config, store);
  await client.mine({ blocks: 1 });
  await restarted.tick();
  assert.deepEqual(store.pending(chainId), reserved);
  assert.equal(store.status(first)?.state, 'submitted');
  assert.equal(store.status(second)?.state, 'queued');
  await client.mine({ blocks: 1 });
  await restarted.tick();
  assert.equal(store.pending(chainId), undefined);
  for (const id of [first, second]) {
    assert.equal(store.status(id)?.state, 'failed');
    assert.match(store.status(id)?.error ?? '', /absent/);
  }
});

for (const state of ['queued', 'submitted']) test(`a temporary RPC failure and a short reorg preserve ${state} ballots`, async t => {
  const { client, create, signed, settings, chainId, alice, publishedReceipt } = await setup(t);
  const beforeCreation = await client.snapshot();
  const { track } = await create();
  const store: RelayStore = state === 'submitted' ? new CrashAfterReservation(':memory:') : new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1 }, store);
  await publisher.checkTrack(track);
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 1).ids;
  if (state === 'submitted') await assert.rejects(publisher.tick(), /Simulated crash/);
  const fetchRpc = globalThis.fetch;
  let malformed = false;
  const rpc = t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string' && JSON.parse(init.body).method === 'eth_getCode') {
      if (malformed) return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: null });
      return new Response('Temporary RPC outage', { status: 503 });
    }
    return fetchRpc(url, init);
  });
  await assert.rejects(publisher.tick(), /HTTP request failed/);
  malformed = true;
  await assert.rejects(publisher.tick(), /invalid track code/);
  rpc.mock.restore();
  assert.equal(store.status(id)?.state, state);
  assert.equal(store.missingTrack(chainId, track), undefined);
  await client.revert({ id: beforeCreation });
  await client.mine({ blocks: 1 });
  await publisher.tick();
  await publisher.tick();
  assert.equal(store.status(id)?.state, state);
  assert.ok(store.missingTrack(chainId, track));
  assert.equal((await create()).track, track);
  await publisher.tick();
  assert.equal(store.missingTrack(chainId, track), undefined);
  await publishedReceipt(store.pending(chainId)!.hash);
  await publisher.tick();
  assert.equal(store.status(id)?.state, 'confirmed');
});

test('a fork resets the absence check while another sponsor transaction is stalled', async t => {
  const { client, create, signed, settings, chainId, alice } = await setup(t);
  const active = await create();
  const beforeCreation = await client.snapshot();
  const { track } = await create();
  const store = new CrashAfterReservation(':memory:');
  t.after(() => store.close());
  const config = { ...settings, tracks: [active.track, track] };
  const publisher = await createPublisher(config, store);
  store.enqueue(chainId, active.track, [await signed(active.track, alice, 1)], 2);
  const [id] = store.enqueue(chainId, track, [await signed(track, alice, 2)], 2).ids;
  await client.revert({ id: beforeCreation });
  await assert.rejects(publisher.tick(), /Simulated crash/);
  const pending = store.pending(chainId)!;
  const capped = await createPublisher({ ...config, maxGas: 1n }, store);
  const fork = await client.snapshot();
  await client.mine({ blocks: 1 });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'queued');

  await client.revert({ id: fork });
  await client.increaseTime({ seconds: 10 });
  await client.mine({ blocks: 2 });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'queued');
  await client.mine({ blocks: 1 });
  await capped.tick();
  assert.equal(store.status(id)?.state, 'failed');
  assert.deepEqual(store.pending(chainId), pending);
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

test('splits a batch when the sponsor balance caps the RPC estimate before it returns a number', async t => {
  const { client, create, settings, chainId, sponsor, publishedReceipt } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const votes = await Promise.all(Array.from({ length: settings.batchSize }, async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    return { voter: wallet.address, choice: 1 as const, signature: await wallet.signTypedData(ballot(chainId, track, 1)) };
  }));
  const estimate = (count: number) => client.estimateGas({ account: sponsor.address, to: track, blockTag: 'pending',
    maxFeePerGas: settings.maxFeePerGas, maxPriorityFeePerGas: 1n,
    data: encodeFunctionData({ abi: packedAbi, functionName: 'submitBallots', args: [packBallots(votes.slice(0, count))] }) });
  const affordable = 150_000n;
  assert.ok(await estimate(votes.length) > affordable);
  const balance = settings.maxFeePerGas * affordable;
  await client.setBalance({ address: sponsor.address, value: balance });
  assert.ok(await estimate(8) < affordable);
  const publisher = await createPublisher({ ...settings, tracks: [track], confirmations: 1 }, store);
  const { ids } = store.enqueue(chainId, track, votes, votes.length);
  await publisher.tick();
  const pending = store.pending(chainId)!;
  assert.ok(pending.ids.length > 0 && pending.ids.length < ids.length);
  assert.deepEqual(pending.ids, ids.slice(0, pending.ids.length));
  assert.deepEqual(store.next(chainId, track, ids.length).map(row => row.id), ids.slice(pending.ids.length));
  const tx = parseTransaction(pending.raw);
  assert.ok(tx.gas! <= settings.maxGas && tx.gas! * tx.maxFeePerGas! <= balance);
  await publishedReceipt(pending.hash);
});

test('only size-related estimate failures split batches and an unaffordable single ballot stays queued', async t => {
  const { create, signed, settings, chainId, alice, bob } = await setup(t);
  const { track } = await create();
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher({ ...settings, tracks: [track] }, store);
  const { ids } = store.enqueue(chainId, track, [await signed(track, alice, 1), await signed(track, bob, 2)], 2);
  const fetchRpc = globalThis.fetch;
  let calls = 0, failure = 'outage';
  const rpc = t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = typeof init?.body === 'string' && JSON.parse(init.body);
    if (request?.method === 'eth_estimateGas') {
      calls++;
      if (failure === 'outage') return new Response('Temporary RPC outage', { status: 503 });
      if (failure === 'contract') return Response.json({ jsonrpc: '2.0', id: request.id,
        error: { code: 3, message: 'execution reverted', data: '0x12345678' } });
      return Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'insufficient funds' } });
    }
    return fetchRpc(url, init);
  });
  await assert.rejects(publisher.tick(), /HTTP request failed/);
  assert.equal(calls, 1);
  failure = 'contract';
  await assert.rejects(publisher.tick(), /execution reverted/i);
  assert.equal(calls, 2);
  failure = 'funds';
  await assert.rejects(publisher.tick(), /insufficient funds/);
  assert.equal(calls, 4);
  assert.equal(store.pending(chainId), undefined);
  assert.deepEqual(store.next(chainId, track, 2).map(row => row.id), ids);
  rpc.mock.restore();
});
