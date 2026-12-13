import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, getAddress, toHex, zeroHash, type Hex } from 'viem';
import { simulateAction } from '../../app/actions-ui/actionSimulation.ts';

const democracy = toHex(1, { size: 20 }), bond = toHex(2, { size: 20 });
const destination = toHex(0xabcdef, { size: 20 }), blockNumber = 42n;
const yes = toHex(1, { size: 32 });

function simulate(data: Hex, result: Hex, code?: Hex, asset = bond) {
  const client = createPublicClient({ transport: custom({ async request({ method, params }) {
    if (method === 'eth_call') {
      assert.equal(params[0].from, democracy);
      assert.equal(params[0].to, destination);
      assert.equal(params[0].data, data);
      assert.equal(params[1], toHex(blockNumber));
      return result;
    }
    assert.equal(method, 'eth_getCode');
    assert.ok(code, 'Unexpected code lookup');
    assert.deepEqual(params, [destination, toHex(blockNumber)]);
    return code;
  } }, { retryCount: 0 }) });
  return simulateAction(client, { democracy, destination, data, bond: asset, blockNumber });
}

test('transfer, approve and transferFrom require exactly one ABI true when returning data', async () => {
  for (const selector of ['0xa9059cbb', '0x095EA7B3', '0x23b872dd'] as const) {
    const data = `${selector}${zeroHash.slice(2)}` as Hex;
    await simulate(data, yes);
    for (const result of [zeroHash, '0x01', toHex(2, { size: 32 }), `${yes}00`] as const) {
      await assert.rejects(simulate(data, result), /Token action failed/);
    }
  }
  await simulate('0x12345678', zeroHash);
  await simulate('0x', '0x');
});

test('only a contract other than the proposal bond token may omit a token return value', async () => {
  await simulate('0xa9059cbb', '0x', '0x00');
  await assert.rejects(simulate('0xa9059cbb', '0x', '0x'), /Token action failed/);
  await assert.rejects(simulate('0xa9059cbb', '0x', undefined, getAddress(destination)), /Token action failed/);
  await simulate('0xa9059cbb', yes, undefined, getAddress(destination));
});
