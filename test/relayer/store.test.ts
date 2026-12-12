import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAddress, keccak256, toHex, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ballot, type Choice } from '../../utils/signedVote.ts';
import { ballotId, QueueFullError, RelayStore } from '../../relayer/store.ts';

const chain = 31337;
const track = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const otherTrack = getAddress('0x1000000000000000000000000000000000000000');
const sponsor = privateKeyToAccount(toHex(1, { size: 32 })).address;
const raw = '0xf00d';
const hash = keccak256(raw);
const block = { number: 10n, hash: keccak256('0x10') };
async function sign(key: number, choice: Choice, subject = track) {
  const account = privateKeyToAccount(toHex(key, { size: 32 }));
  return { voter: account.address, choice, signature: await account.signTypedData(ballot(chain, subject, choice)) };
}
function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'topic-relay-'));
  const path = join(dir, 'queue.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

test('older unmined failure anchors cannot authorize a repair ahead of the same nonce', async t => {
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const signer = privateKeyToAccount(toHex(1, { size: 32 }));
  const { ids } = store.enqueue(chain, track, [await sign(1, 4), await sign(2, 1)], 2);
  const tx = { chainId: chain, nonce: 0, to: track, gas: 100_000n, maxFeePerGas: 20n, maxPriorityFeePerGas: 1n };
  const first = await signer.signTransaction({ ...tx, data: '0x04' });
  const second = await signer.signTransaction({ ...tx, data: '0x01' });
  store.markSubmitted(chain, track, [ids[0]], keccak256(first), first);
  store.fail(keccak256(first), 'Unmined blank', block);
  store.markSubmitted(chain, track, [ids[1]], keccak256(second), second);
  store.reopenAnchor(chain, block.hash, [track]);
  assert.equal(store.needsNonceRepair(keccak256(first)), false);
  assert.ok(store.suspendBlanks(store.pending(chain)!, chain, block));
  assert.equal(store.pending(chain)?.raw, second);
  assert.equal(store.status(ids[0])?.state, 'failed');
});

test('upgrading a queue retains signed alternatives and compacted receipt positions across restarts', async t => {
  const path = database(t);
  const votes = [await sign(1, 4), await sign(2, 1)];
  const replacement = '0x1234';
  let store = new RelayStore(path);
  try {
    const { ids } = store.enqueue(chain, track, votes, 2);
    store.markSubmitted(chain, track, ids, hash, raw);
    store.confirm(hash, 7n, block, false);
    store.close();
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec('CREATE TABLE compatible_batches (original TEXT PRIMARY KEY, raw TEXT, mined_hash TEXT)');
      legacy.prepare('INSERT INTO compatible_batches VALUES (?,?,?)').run(hash, replacement, keccak256(replacement));
    } finally { legacy.close(); }
    store = new RelayStore(path);
    assert.equal(store.status(ids[1])?.transactionHash, keccak256(replacement));
    assert.equal(store.status(ids[1])?.record, 0);
    store.reopenAnchor(chain, block.hash, [track]);
    assert.deepEqual(store.pending(chain)?.variants, [replacement]);
    assert.ok(store.reserveVariant(hash, '0xabcd', true, 1));
    assert.equal(store.reserveVariant(hash, '0xffff', true, 1), false);
    store.confirm(hash, 2n, block, false, { hash: keccak256(replacement), raw: replacement });
    store.finalizeThrough(chain, block.number, store.observationRevision());
    store.close();
    store = new RelayStore(path);
    assert.equal(store.hasAnchors(chain), false);
    assert.deepEqual(store.status(ids[1]), {
      id: ids[1], track, state: 'confirmed', transactionHash: keccak256(replacement), batch: '2', record: 0
    });
  } finally { store.close(); }
});

test('a reverted replacement reports the mined hash until its block is orphaned', async t => {
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const { ids } = store.enqueue(chain, track, [await sign(1, 4), await sign(2, 1)], 2);
  store.markSubmitted(chain, track, ids, hash, raw);
  const replacement = '0x1234';
  assert.ok(store.reserveVariant(hash, replacement, true, 0));
  store.fail(hash, 'Publication reverted.', block, { hash: keccak256(replacement), raw: replacement });
  for (const id of ids) {
    assert.equal(store.status(id)?.state, 'failed');
    assert.equal(store.status(id)?.transactionHash, keccak256(replacement));
    assert.equal(store.status(id)?.record, undefined);
  }
  store.reopenAnchor(chain, block.hash, [track]);
  assert.equal(store.pending(chain)?.variants[0], replacement);
  for (const id of ids) assert.equal(store.status(id)?.transactionHash, hash);
});

test('opening a two-choice queue preserves its records and capacity when adding blank ballots', async t => {
  const path = database(t);
  const [yes, no, blank] = await Promise.all([sign(2, 2), sign(3, 1), sign(4, 4)]);
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE ballots (
        id TEXT NOT NULL UNIQUE, chain_id INTEGER NOT NULL, track TEXT NOT NULL,
        voter TEXT NOT NULL, choice INTEGER NOT NULL CHECK(choice IN (1, 2)), signature TEXT NOT NULL,
        state TEXT NOT NULL, tx_hash TEXT, ordinal INTEGER, batch TEXT, error TEXT
      );
      CREATE TABLE track_usage (
        chain_id INTEGER NOT NULL, track TEXT NOT NULL, admitted INTEGER NOT NULL, outstanding INTEGER NOT NULL,
        PRIMARY KEY (chain_id, track)
      );
    `);
    const insert = legacy.prepare(`INSERT INTO ballots (id, chain_id, track, voter, choice, signature, state)
      VALUES (?, ?, ?, ?, ?, ?, 'queued')`);
    for (const vote of [yes, no]) insert.run(ballotId(chain, track, vote), chain, track, vote.voter, vote.choice, vote.signature);
    legacy.prepare('INSERT INTO track_usage VALUES (?, ?, 2, 2)').run(chain, track);
  } finally { legacy.close(); }

  const store = new RelayStore(path);
  try {
    assert.throws(() => store.enqueue(chain, track, [blank], 2), QueueFullError);
    store.enqueue(chain, track, [blank], 3, 3);
    assert.deepEqual(store.next(chain, track, 3).map(r => r.vote), [yes, no, blank]);
    store.markSubmitted(chain, track, [ballotId(chain, track, yes)], hash, raw);
    store.confirm(hash, 0n, block);
  } finally { store.close(); }
  const reopened = new RelayStore(path);
  try {
    assert.equal(reopened.status(ballotId(chain, track, yes))?.state, 'confirmed');
    assert.deepEqual(reopened.next(chain, track, 3).map(r => r.vote), [no, blank]);
    reopened.enqueue(chain, track, [await sign(5, 4)], 3, 4);
  } finally { reopened.close(); }
});

test('durable signed batches retain their original transaction and calldata order across restart', async t => {
  const path = database(t);
  const [yes, no] = await Promise.all([sign(2, 2), sign(2, 1)]);
  const ids = [ballotId(chain, track, yes), ballotId(chain, track, no)];
  assert.notEqual(ids[0], ids[1]);
  const original = new RelayStore(path);
  try {
    original.bind(chain, sponsor);
    assert.deepEqual(original.enqueue(chain, track, [yes, no], 2).ids, ids);
    assert.deepEqual(original.next(chain, track.toLowerCase() as Address, 10).map(entry => entry.id), ids);
    original.markSubmitted(chain, track, [ids[1], ids[0]], hash, raw);
    assert.deepEqual(original.status(ids[0]), { id: ids[0], state: 'submitted', transactionHash: hash, track });
    assert.deepEqual(original.next(chain, track, 10), []);
  } finally { original.close(); }
  const restarted = new RelayStore(path);
  try {
    restarted.bind(chain, sponsor);
    assert.throws(() => restarted.bind(1, sponsor), /different chain or sponsor/);
    assert.throws(() => restarted.bind(chain, yes.voter), /different chain or sponsor/);
    assert.deepEqual(restarted.pending(chain), { hash, raw, track, ids: [ids[1], ids[0]], blankCount: 0, variants: [] });
    restarted.expire(chain, track, block);
    assert.equal(restarted.hasAnchors(chain), false);
    // Retrying an accepted ballot is safe even after an operator lowers either limit.
    assert.deepEqual(restarted.enqueue(chain, track, [yes], 1, 1).ids, [ids[0]]);
    const batch = 2n ** 200n;
    restarted.confirm(hash, batch, block);
    restarted.confirm(hash, 0n, block);
    restarted.fail(hash, 'late worker');
    assert.equal(restarted.pending(chain), undefined);
    ids.forEach((id, i) => assert.deepEqual(restarted.status(id),
      { id, track, state: 'confirmed', transactionHash: hash, batch: batch.toString(), record: 1 - i }));
  } finally { restarted.close(); }
});

test('overlapping submissions share records, and either capacity limit rolls the whole request back', async t => {
  const path = database(t);
  const first = new RelayStore(path), second = new RelayStore(path);
  try {
    const [a, b, c, d, external] = await Promise.all([sign(2, 2), sign(3, 1), sign(4, 2), sign(5, 1), sign(6, 2, otherTrack)]);
    const submit = (votes: typeof a[]) => first.enqueue(chain, track, votes, 3, 3);
    const [aid, bid] = submit([a, b]).ids;
    const repeated = second.enqueue(chain, track, [b, b, c], 3, 3);
    const cid = ballotId(chain, track, c);
    assert.deepEqual(repeated.ids, [bid, bid, cid]);
    // Both workers read the same queue, but only one gets to reserve a signed batch.
    const stale = second.next(chain, track, 2);
    first.markSubmitted(chain, track, [aid], hash, raw);
    assert.throws(() => second.markSubmitted(chain, track, stale.map(e => e.id), keccak256('0xf1'), '0xf1'), /pending transaction/);
    assert.throws(() => submit([a, d]), QueueFullError);
    assert.equal(first.status(ballotId(chain, track, d)), undefined);
    first.fail(hash, 'Transaction reverted.');
    assert.deepEqual(second.status(aid), { id: aid, track, state: 'failed', transactionHash: hash, error: 'Transaction reverted.' });
    assert.throws(() => submit([b, d]), /sponsorship limit/);
    assert.equal(second.status(ballotId(chain, track, d)), undefined);
    assert.throws(() => second.markSubmitted(chain, track, [bid, aid], keccak256('0xf2'), '0xf2'), /no longer queued/);
    assert.equal(first.pending(chain), undefined);
    assert.equal(first.status(bid)?.state, 'queued');
    first.enqueue(chain, otherTrack, [external], 3, 1);
    second.expire(chain, track, block);
    assert.equal(first.status(cid)?.state, 'expired');
    assert.equal(first.status(ballotId(chain, otherTrack, external))?.state, 'queued');
    assert.equal(first.status(toHex(42, { size: 32 })), undefined);
  } finally { first.close(); second.close(); }
});

test('reopening a shared block restores each expired queue slot and signed reservation exactly once', async t => {
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const [a, b, c, d] = await Promise.all([sign(2, 2), sign(3, 1), sign(4, 2), sign(5, 1, otherTrack)]);
  const { ids: [submitted, expired] } = store.enqueue(chain, track, [a, b], 2, 2);
  store.markSubmitted(chain, track, [submitted], hash, raw);
  store.confirm(hash, 0n, block);
  store.expire(chain, track, block);
  assert.deepEqual(store.anchors(chain), [block]);
  assert.equal(store.status(expired)?.state, 'expired');
  const [later] = store.enqueue(chain, otherTrack, [d], 1).ids;
  const otherBlock = { number: block.number + 1n, hash: keccak256('0x11') };
  store.expire(chain, otherTrack, otherBlock);
  store.reopenAnchor(chain, block.hash, [track, otherTrack]);
  store.reopenAnchor(chain, block.hash, [track, otherTrack]);
  assert.deepEqual(store.pending(chain)?.ids, [submitted]);
  assert.deepEqual(store.next(chain, track, 2).map(row => row.id), [expired]);
  assert.equal(store.status(later)?.state, 'expired');
  assert.deepEqual(store.enqueue(chain, track, [b], 2, 2).ids, [expired]);
  assert.throws(() => store.enqueue(chain, track, [c], 2, 3), QueueFullError);
  store.confirm(hash, 0n, otherBlock);
  assert.deepEqual(store.enqueue(chain, track, [c], 2, 3).ids, [ballotId(chain, track, c)]);
  store.finalizeThrough(chain, otherBlock.number, store.observationRevision());
  assert.deepEqual(store.anchors(chain), []);
  store.reopenAnchor(chain, otherBlock.hash, [track, otherTrack]);
  assert.equal(store.status(later)?.state, 'expired');
  assert.equal(store.status(submitted)?.state, 'confirmed');
});

test('an orphaned expiry cannot revive withdrawn sponsorship or leak queue slots', async t => {
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const [id] = store.enqueue(chain, track, [await sign(2, 1)], 1).ids;
  store.expire(chain, track, block);
  store.failQueuedOutside(chain, [otherTrack]);
  store.reopenAnchor(chain, block.hash, [otherTrack]);
  assert.equal(store.status(id)?.state, 'failed');
  assert.match(store.status(id)!.error!, /no longer sponsored/);
  assert.equal(store.next(chain, track, 1).length, 0);
  store.enqueue(chain, otherTrack, [await sign(3, 2, otherTrack)], 1);
});

test('stale signed transactions cannot reserve another nonce after the outbox empties', async t => {
  const path = database(t);
  const first = new RelayStore(path), second = new RelayStore(path);
  try {
    const [a, b] = await Promise.all([sign(2, 2), sign(3, 1)]);
    const { ids: [aid, bid] } = first.enqueue(chain, track, [a, b], 2);
    const revision = second.revision(chain);
    first.markSubmitted(chain, track, [aid], hash, raw, revision);
    first.confirm(hash, 0n, block);
    assert.throws(() => second.markSubmitted(chain, track, [bid], keccak256('0xf1'), '0xf1', revision), /Another publisher/);
    assert.equal(second.status(bid)?.state, 'queued');
    assert.equal(second.revision(chain), revision + 1);
    assert.throws(() => second.markSubmitted(chain, track, [aid], keccak256('0xf2'), '0xf2', revision + 1), /no longer queued/);
    assert.equal(second.revision(chain), revision + 1);
    second.markSubmitted(chain, track, [bid], keccak256('0xf1'), '0xf1', revision + 1);
    assert.equal(first.revision(chain), revision + 2);
  } finally { second.close(); first.close(); }
});

test('removing a sponsored track fails its queued records and preserves an already submitted batch', async t => {
  const store = new RelayStore(database(t));
  try {
    const [a, b, other] = await Promise.all([sign(2, 1), sign(3, 2), sign(4, 2, otherTrack)]);
    const { ids: [submitted, queued] } = store.enqueue(chain, track, [a, b], 3);
    const { ids: [retained] } = store.enqueue(chain, otherTrack, [other], 3);
    store.markSubmitted(chain, track, [submitted], hash, raw, 0);
    store.failQueuedOutside(chain, [otherTrack]);
    assert.equal(store.pending(chain)?.hash, hash);
    assert.equal(store.status(submitted)?.state, 'submitted');
    assert.equal(store.status(queued)?.state, 'failed');
    assert.equal(store.status(retained)?.state, 'queued');
    store.failQueuedOutside(chain, []);
    assert.equal(store.status(retained)?.state, 'failed');
    store.confirm(hash, 1n, block);
    assert.equal(store.status(submitted)?.state, 'confirmed');
  } finally { store.close(); }
});
