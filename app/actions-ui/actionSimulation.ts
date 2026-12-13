import { toFunctionSelector, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { same } from '../model.ts';

const tokenWrites = new Set<string>([
  toFunctionSelector('transfer(address,uint256)'),
  toFunctionSelector('transferFrom(address,address,uint256)'),
  toFunctionSelector('approve(address,uint256)'),
]);
const abiTrue = toHex(1, { size: 32 });

interface Simulation {
  democracy: Address;
  destination: Address;
  data: Hex;
  bond: Address;
  blockNumber: bigint;
}

export async function simulateAction(client: Pick<PublicClient, 'call' | 'getCode'>, action: Simulation) {
  const { democracy, destination, data, blockNumber } = action;
  const { data: result } = await client.call({ account: democracy, to: destination, data, blockNumber });
  // Match Democracy.checkTokenResult, including contracts that share a selector but return nothing.
  if (!tokenWrites.has(data.slice(0, 10).toLowerCase()) || result === abiTrue) return;
  if ((!result || result === '0x') && !same(destination, action.bond)) {
    const code = await client.getCode({ address: destination, blockNumber });
    if (code && code !== '0x') return;
  }
  throw Error('Token action failed in simulation. Check the destination, balance and allowance, then review the proposal again.');
}
