import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, parseAbi } from 'viem';
import type { Address, PublicClient } from 'viem';

const policy = parseAbi(['function quorumPolicyCodeHash() view returns (bytes32)']);

export function missingSelector(error: unknown) {
  return error instanceof BaseError && error.walk(cause =>
    cause instanceof ContractFunctionZeroDataError ||
    (cause instanceof ContractFunctionRevertedError && (!cause.raw || cause.raw === '0x') &&
      (!cause.reason || cause.reason === 'execution reverted')));
}

// An empty revert alone is ambiguous. Confirm the immutable policy getter is absent at the
// same block before falling back to unfiltered balances on a pre-exceptions track.
export async function legacyTrackFallback(client: PublicClient, { address, blockNumber }: { address: Address; blockNumber: bigint },
  error: unknown): Promise<undefined> {
  if (!missingSelector(error)) throw error;
  try { await client.readContract({ address, blockNumber, abi: policy, functionName: 'quorumPolicyCodeHash' }); }
  catch (cause) {
    if (missingSelector(cause)) return undefined;
    throw cause;
  }
  throw error;
}
