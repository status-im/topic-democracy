import { expect, it } from 'vitest';
import { toFunctionSelector, toHex, zeroHash } from 'viem';
import { publishOrImport } from '../../app/actions-ui/common.tsx';
import { parameterValues } from '../../app/actions-ui/parameterValues.ts';
import { manifestStore } from '../../storage/manifest.ts';

const word = '0x' + 'AB'.repeat(32);
const values = parameterValues(`${word}\n0`);
const signature = 'setLimit(uint256)';
const action = { topic: zeroHash, destination: toHex(1, { size: 20 }), data: toFunctionSelector(signature), values, signature };
const form = {
  version: 1, kind: 'proposal', chainId: 31337, title: 'Choose a limit', description: 'Vote',
  context: { democracy: toHex(2, { size: 20 }) }, action
};

async function pin(manifest) {
  const bytes = new Map();
  const store = manifestStore({
    async put(data, digest) { bytes.set(digest, data); },
    async get(digest) { return bytes.get(digest); }
  });
  const ref = await store.publish(manifest);
  return { store, ref };
}

it('imports equivalent ABI words while preserving the pinned CID, digest and original spelling', async () => {
  const pinned = { ...form, action: { ...action, values: [word, zeroHash] } };
  const { store, ref } = await pin(pinned);
  expect(values[0]).toBe(word.toLowerCase());
  await expect(publishOrImport(store, form, ref.cid)).resolves.toEqual({ ...ref, manifest: pinned });
});

it.each([
  ['reordered choices', { action: { ...action, values: [...values].reverse() } }],
  ['a different word', { action: { ...action, values: [values[0], toHex(1, { size: 32 })] } }],
  ['a fixed call', { action: { ...action, values: undefined, signature: undefined } }],
  ['an extra action field', { action: { ...action, note: 'extra' } }],
  ['a changed selector', { action: { ...action, signature: 'setMaximum(uint256)', data: toFunctionSelector('setMaximum(uint256)') } }],
  ['selector casing', { action: { ...action, data: action.data.toUpperCase().replace('0X', '0x') } }],
  ['a different destination', { action: { ...action, destination: form.context.democracy } }],
  ['extra context', { context: { ...form.context, values } }],
  ['description casing', { description: 'vote' }]
])('rejects a pinned manifest with %s', async (_, difference) => {
  const { store, ref } = await pin({ ...form, ...difference });
  await expect(publishOrImport(store, form, ref.cid)).rejects.toThrow(/Pinned manifest differs/);
});
