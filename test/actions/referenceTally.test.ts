import assert from 'node:assert/strict';
import test from 'node:test';
import { concatHex, maxUint256, toHex, zeroAddress, zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { allocateWeight, key, passesQuorum, replayInbox, type Outcome } from '../../utils/referenceTally.ts';
import { ballot } from '../../utils/signedVote.ts';

test('rounded balances cannot approve a tie or exhaust a supply-based majority', () => {
  const tally = { approve: 1n, reject: 0n, blank: 100n };
  for (const quorum of [0, 1]) {
    assert.equal(passesQuorum(quorum, tally, 99n), false);
    assert.equal(passesQuorum(quorum, tally, 100n), false);
    assert.equal(passesQuorum(quorum, { ...tally, reject: 1n }, 101n), false);
    assert.equal(passesQuorum(quorum, tally, 101n), true);
  }
  assert.equal(passesQuorum(2, tally), true);
});

test('packed replay commits invalid records, collapses duplicate decisions, and honors the last direct choice', async () => {
  const chain = 31337, track = toHex(1234, { size: 20 });
  const wallet = privateKeyToAccount(toHex(23, { size: 32 }));
  const approve = concatHex(['0x02', await wallet.signTypedData(ballot(chain, track, 2))]);
  const reject = concatHex(['0x01', await wallet.signTypedData(ballot(chain, track, 1))]);
  const badV = concatHex(['0x02', zeroHash, toHex(1, { size: 32 }), '0x25']);
  const highS = concatHex(['0x01', zeroHash, toHex(maxUint256, { size: 32 }), '0x1b']);
  const repeated = { batch: concatHex([approve, approve, badV, highS]) };
  const first = await replayInbox(chain, track, [repeated]);
  assert.equal(first.choices.size, 1);
  assert.equal(first.choices.get(key(wallet.address)), 2);
  assert.equal(first.count, 4n);
  const both = await replayInbox(chain, track, [repeated, { batch: reject }]);
  assert.equal(both.choices.get(key(wallet.address)), 3);
  assert.notEqual(both.digest, first.digest);
  const direct = { direct: { voter: wallet.address, choice: 2 } };
  const overridden = await replayInbox(chain, track, [direct, { direct: { voter: wallet.address, choice: 1 } }, repeated, { batch: reject }]);
  assert.equal(overridden.choices.get(key(wallet.address)), 1);
  await assert.rejects(replayInbox(chain, track, [{ batch: '0x01' }]), /Invalid packed/);
});

test('allocation distinguishes defaults, first voters inside cycles, conflicts and missing witnesses', () => {
  const [a, b, c, d, e, f, g] = Array.from({ length: 7 }, (_, i) => toHex(i + 1, { size: 20 }));
  const weights = new Map([[a, 1n], [b, 2n], [c, 4n], [d, 8n], [e, 16n]]);
  const choices = new Map([[b, 1 as Outcome], [c, 2 as Outcome], [f, 3 as Outcome]]);
  const edges = new Map([[a, zeroAddress], [zeroAddress, f], [b, c], [c, b], [d, c], [e, g], [g, e]]);
  assert.deepEqual(allocateWeight(weights, edges, choices, 31n), {
    approve: 12n, reject: 2n, conflict: 1n, blank: 0n, unrepresented: 16n, eligibleWeight: 31n
  });
  assert.throws(() => allocateWeight(weights, edges, choices, 32n), /Incomplete/);
  edges.delete(zeroAddress);
  assert.throws(() => allocateWeight(weights, edges, choices, 31n), /Missing closing-block/);
});

test('a signed blank stops delegation, conflicts with a distinct signature, and yields to the last direct ballot', async () => {
  const chain = 31337, track = toHex(2345, { size: 20 });
  const wallet = privateKeyToAccount(toHex(57, { size: 32 }));
  const voter = key(wallet.address), follower = toHex(1, { size: 20 }), delegate = toHex(2, { size: 20 });
  const blank = concatHex(['0x04', await wallet.signTypedData(ballot(chain, track, 4))]);
  const approve = concatHex(['0x02', await wallet.signTypedData(ballot(chain, track, 2))]);
  const reserved = concatHex(['0x03', await wallet.signTypedData(ballot(chain, track, 4))]);
  const inbox = [{ batch: concatHex([blank, blank, reserved]) }, { direct: { voter: delegate, choice: 2 } }];
  const { choices } = await replayInbox(chain, track, inbox);
  assert.equal(choices.size, 2);
  const weights = new Map([[voter, 5n], [follower, 2n], [delegate, 3n]]);
  const edges = new Map([[follower, voter], [voter, delegate]]);
  assert.deepEqual(allocateWeight(weights, edges, choices, 10n), {
    approve: 3n, reject: 0n, conflict: 0n, blank: 7n, unrepresented: 0n, eligibleWeight: 10n
  });
  const conflict = [...inbox, { batch: approve }];
  assert.equal((await replayInbox(chain, track, conflict)).choices.get(voter), 3);
  const direct = [{ direct: { voter, choice: 1 } }, { direct: { voter, choice: 4 } }];
  assert.equal((await replayInbox(chain, track, [...direct, ...conflict])).choices.get(voter), 4);
  await assert.rejects(replayInbox(chain, track, [{ direct: { voter, choice: 3 } }]), /Invalid direct choice/);
});
