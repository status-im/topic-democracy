import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, encodeErrorResult, padHex, parseAbi, toFunctionSelector, toHex, zeroHash, type Hex } from 'viem';
import { readEffectiveVoter } from '../../app/actions-ui/effectiveVoter.ts';

const track = toHex(1, { size: 20 }), holder = toHex(2, { size: 20 }), delegate = toHex(3, { size: 20 });
const height = 42n, yes = toHex(1, { size: 32 });
const revert = (data: Hex, message = 'execution reverted') => Object.assign(Error(message), { code: 3, data });
const reason = (message: string) => revert(encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: [message] }));

async function lookup(packed: boolean, ...expected: [string, Hex | Error][]) {
  const client = createPublicClient({ transport: custom({ async request({ method, params }) {
    const call = expected.shift();
    assert.ok(call, 'Unexpected lookup');
    const [name, result] = call;
    assert.equal(method, 'eth_call');
    assert.equal(params[0].to, track);
    assert.equal(params[0].data, toFunctionSelector(name + '(address)') + padHex(holder).slice(2));
    assert.equal(params[1], toHex(height));
    if (result instanceof Error) throw result;
    return result;
  } }, { retryCount: 0 }) });
  try { return await readEffectiveVoter(client, track, holder, height, packed); }
  finally { assert.equal(expected.length, 0, 'Missing lookup'); }
}

test('a holder’s own ballot wins before any delegation lookup on either track', async () => {
  for (const packed of [false, true]) assert.equal(await lookup(packed, ['voteMap', yes]), holder);
});

test('individual claims and unfinished packed walks use the epoch-checked lookup at the same block', async () => {
  assert.equal(await lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', padHex(delegate)]), delegate);
  assert.equal(await lookup(true, ['voteMap', zeroHash], ['counted', zeroHash], ['cachedDelegateOf', padHex(delegate)]), delegate);
});

test('completed packed walks report the stored representative or no voter without walking again', async () => {
  assert.equal(await lookup(true, ['voteMap', zeroHash], ['counted', yes], ['tabulated', padHex(delegate)]), delegate);
  assert.equal(await lookup(true, ['voteMap', zeroHash], ['counted', yes], ['tabulated', zeroHash]), undefined);
});

test('only a missing cache selector falls back to the legacy lookup', async () => {
  for (const missing of ['0x', revert('0x')] as const) {
    assert.equal(await lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', missing], ['delegateOf', padHex(delegate)]), delegate);
  }
  assert.equal(await lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', reason('No delegate voted')]), undefined);
  assert.equal(await lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', '0x'],
    ['delegateOf', revert('0x', 'execution reverted: No delegate voted')]), undefined);
  await assert.rejects(lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', reason('Other failure')]), /Other failure/);
  await assert.rejects(lookup(false, ['voteMap', zeroHash], ['cachedDelegateOf', Error('RPC unavailable')]), /RPC unavailable/);
  await assert.rejects(lookup(true, ['voteMap', zeroHash], ['counted', yes], ['tabulated', Error('RPC unavailable')]), /RPC unavailable/);
});
