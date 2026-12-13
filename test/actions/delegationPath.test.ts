import assert from 'node:assert/strict';
import test from 'node:test';
import { toHex, zeroAddress, type Address } from 'viem';
import { traceDelegation } from '../../app/actions-ui/delegationPath.ts';

const holder = toHex(42, { size: 20 });
const delegate = toHex(43, { size: 20 });

test('delegation paths stop at a self-delegate without adding a duplicate step', async () => {
  assert.deepEqual(await traceDelegation(holder, async address => address), { hops: [holder], end: 'self' });
  assert.deepEqual(await traceDelegation(holder, async () => delegate), { hops: [holder, delegate], end: 'self' });
});

test('an unset choice can terminate, lead to a default or cycle back to the same holder', async () => {
  const throughDefault = (fallback: Address) => traceDelegation(holder,
    async address => address === holder ? zeroAddress : fallback);
  assert.deepEqual(await throughDefault(zeroAddress), { hops: [holder, zeroAddress], end: 'unset' });
  assert.deepEqual(await throughDefault(delegate), { hops: [holder, zeroAddress, delegate], end: 'self' });
  assert.deepEqual(await throughDefault(holder), { hops: [holder, zeroAddress, holder], end: 'cycle' });
});

test('the viewer bounds its reads and preserves the final unverified hop', async () => {
  let count = 0;
  const path = await traceDelegation(holder, async () => toHex(++count, { size: 20 }));
  assert.equal(count, 32);
  assert.equal(path.hops.length, 33);
  assert.equal(path.end, 'limit');
});
