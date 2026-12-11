import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, keccak256, toHex, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ballot } from '../../utils/signedVote.ts';
import { ballotId, QueueFullError, RelayStore } from '../../relayer/store.ts';

const chain = 31337;
const track = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
const otherTrack = getAddress('0x1000000000000000000000000000000000000000');
const sponsor = privateKeyToAccount(toHex(1, { size: 32 })).address;
const raw = '0xf00d';
const hash = keccak256(raw);
const block = { number: 10n, hash: keccak256('0x10') };
async function sign(key: number, choice: 1 | 2, subject = track) {
  const account = privateKeyToAccount(toHex(key, { size: 32 }));
  return { voter: account.address, choice, signature: await account.signTypedData(ballot(chain, subject, choice)) };
}
function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'topic-relay-'));
  const path = join(dir, 'queue.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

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
    assert.deepEqual(restarted.pending(chain), { hash, raw, track, ids: [ids[1], ids[0]] });
    restarted.expire(chain, track);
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
    second.expire(chain, track);
    assert.equal(first.status(cid)?.state, 'expired');
    assert.equal(first.status(ballotId(chain, otherTrack, external))?.state, 'queued');
    assert.equal(first.status(toHex(42, { size: 32 })), undefined);
  } finally { first.close(); second.close(); }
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
