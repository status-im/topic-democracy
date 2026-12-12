import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, encodeFunctionData, toHex, zeroHash, type Hex } from 'viem';
import { tokenAbi } from '../../app/actions-ui/contracts.ts';
import { simulateStakeApproval } from '../../app/actions-ui/stakeApproval.ts';

const account = toHex(1, { size: 20 }), bond = toHex(2, { size: 20 }), spender = toHex(3, { size: 20 });
const call = { address: bond, abi: tokenAbi, functionName: 'approve', args: [spender, 5n] } as const;
const yes = toHex(1, { size: 32 });

function simulate(result: Hex, code?: Hex) {
  const client = createPublicClient({ transport: custom({ async request({ method, params }) {
    if (method === 'eth_call') {
      assert.equal(params[0].from, account);
      assert.equal(params[0].to, bond);
      assert.equal(params[0].data, encodeFunctionData(call));
      return result;
    }
    assert.equal(method, 'eth_getCode');
    assert.equal(params[0], bond);
    assert.ok(code, 'Unexpected code lookup');
    return code;
  } }, { retryCount: 0 }) });
  return simulateStakeApproval(client, account, call);
}

test('a direct stake approval accepts ABI true or a contract with no return data', async () => {
  await simulate(yes);
  await simulate('0x', '0x00');
  await assert.rejects(simulate('0x', '0x'), /Stake approval failed/);
  for (const result of [zeroHash, '0x01', toHex(2, { size: 32 }), `${yes}00`] as const) {
    await assert.rejects(simulate(result), /Stake approval failed/);
  }
});
