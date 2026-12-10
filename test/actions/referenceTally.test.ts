import assert from 'node:assert/strict';
import test from 'node:test';
import { concatHex, maxUint256, toHex, zeroAddress, zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { allocateWeight, key, replayInbox, type Outcome } from '../../utils/referenceTally.ts';
import { ballot } from '../../utils/signedVote.ts';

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
    approve: 12n, reject: 2n, conflict: 1n, unrepresented: 16n, eligibleWeight: 31n
  });
  assert.throws(() => allocateWeight(weights, edges, choices, 32n), /Incomplete/);
  edges.delete(zeroAddress);
  assert.throws(() => allocateWeight(weights, edges, choices, 31n), /Missing closing-block/);
});
