import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, zeroAddress } from 'viem';
import type { Address, PublicClient } from 'viem';
import { track } from './contracts.ts';
import { packedAbi } from './packedInbox.ts';

function missingSelector(error: unknown) {
  if (!(error instanceof BaseError)) return false;
  return error.walk(cause => cause instanceof ContractFunctionZeroDataError ||
    cause instanceof ContractFunctionRevertedError && (!cause.raw || cause.raw === '0x') &&
      (!cause.reason || cause.reason === 'execution reverted'));
}

export async function readEffectiveVoter(client: PublicClient, address: Address, holder: Address, blockNumber: bigint, packed: boolean) {
  const query = { address, blockNumber, args: [holder] } as const;
  if (await client.readContract({ ...query, abi: track, functionName: 'voteMap' })) return holder;

  // Only a completed packed walk fixes the representative. Individual claims can change after a reveal.
  if (packed && await client.readContract({ ...query, abi: packedAbi, functionName: 'counted' })) {
    const voter = await client.readContract({ ...query, abi: packedAbi, functionName: 'tabulated' });
    return voter === zeroAddress ? undefined : voter;
  }

  // The contract checks each precomputed segment against the current ballot epoch.
  try {
    const voter = await client.readContract({ ...query, abi: track, functionName: 'cachedDelegateOf' }).catch(error => {
      if (!missingSelector(error)) throw error;
      return client.readContract({ ...query, abi: track, functionName: 'delegateOf' });
    });
    return voter === zeroAddress ? undefined : voter;
  } catch (error) {
    const revert = error instanceof BaseError && error.walk(cause => cause instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError && /^(execution reverted: )?No delegate voted$/.test(revert.reason ?? '')) return undefined;
    throw error;
  }
}
