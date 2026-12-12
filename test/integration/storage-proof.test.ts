import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256, toRlp, type FromRlpReturnType, type Hex } from 'viem';
import { expandProofNodes } from '../../utils/storageProof.ts';

test('expands only embedded nodes on the queried path and preserves explicit witnesses', () => {
  const zeros = '00'.repeat(31);
  const key: Hex = `0x${zeros}12`;
  const leaf = ['0x32', '0x19'] as const;
  const branch: FromRlpReturnType<'hex'>[] = Array(17).fill('0x');
  branch[1] = leaf;
  branch[2] = ['0x35', '0x09'];
  const prefix: Hex = `0x00${zeros}`;
  const root = toRlp([prefix, branch]);
  const full = [root, toRlp(branch), toRlp(leaf)];
  assert.deepEqual(expandProofNodes([root], key), full);
  assert.deepEqual(expandProofNodes(full, key), full);
  assert.deepEqual(expandProofNodes([root], `0x${zeros}34`), full.slice(0, 2)); // Empty branch.
  assert.deepEqual(expandProofNodes([root], `0xff${key.slice(4)}`), [root]); // Divergent extension.

  // The sibling is large enough to give the branch its own hash reference.
  branch[2] = keccak256(toRlp(['0x35', `0x${'99'.repeat(40)}`]));
  const branchRlp = toRlp(branch);
  const rootWithHash = toRlp([prefix, keccak256(branchRlp)]);
  assert.deepEqual(expandProofNodes([rootWithHash, branchRlp], key), [rootWithHash, branchRlp, toRlp(leaf)]);
  assert.throws(() => expandProofNodes([rootWithHash], key), /Missing or mismatched/);
  assert.deepEqual(expandProofNodes([], key), []);
});
