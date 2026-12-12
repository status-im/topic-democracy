import { encodeFunctionData, toHex, type Abi, type Address, type PublicClient } from 'viem';

// Direct allowance changes are verified again via allowance() after mining.
// Governance actions use the separate return rules in Democracy.checkTokenResult.
export async function simulateStakeApproval(client: PublicClient, account: Address,
  call: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }) {
  const { data } = await client.call({ account, to: call.address, data: encodeFunctionData(call) });
  if (data === toHex(1, { size: 32 })) return;
  if (!data || data === '0x') {
    const code = await client.getCode({ address: call.address });
    if (code && code !== '0x') return;
  }
  throw Error('Stake approval failed in simulation. Check the bond token and allowance.');
}
