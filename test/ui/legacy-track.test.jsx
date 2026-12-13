import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeErrorResult, toHex } from 'viem';
import { useGovernance } from '../../app/governance.tsx';
import { useTrackState } from '../../app/actions-ui/TrackSummary.tsx';
import { storageWeightAbi } from '../../app/actions-ui/erc20Proof.ts';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
const [track, token] = [1, 2].map(n => toHex(n, { size: 20 }));
const hash = toHex(3, { size: 32 });

async function load(exceptionError = new ContractFunctionZeroDataError({ functionName: 'quorumExceptions' }), needsProof = false) {
  const readContract = vi.fn(async ({ functionName }) => {
    if (functionName === 'quorumExceptions') throw exceptionError;
    if (needsProof && functionName === 'asset') return toHex(4, { size: 20 });
    if (needsProof && functionName === 'totalSupplyAt') {
      const data = encodeErrorResult({ abi: storageWeightAbi, errorName: 'MissingWeight' });
      throw new ContractFunctionRevertedError({ abi: storageWeightAbi, functionName, data });
    }
    if (['quorumPolicyCodeHash', 'enrollmentRequired', 'asset', 'quorumSupply'].includes(functionName)) {
      throw new ContractFunctionZeroDataError({ functionName });
    }
    return { token, voteBlockEnd: 10n, quorum: 1, totalSupplyAt: 42n }[functionName] ?? 0n;
  });
  useGovernance.mockReturnValue({ addresses: {}, client: { readContract, getBlock: async () => ({ hash }) },
    currentBlock: 12n, currentBlockHash: hash });
  const { result } = renderHook(() => useTrackState(track));
  await waitFor(() => expect(result.current.state || result.current.error).toBeTruthy());
  return { ...result.current, readContract };
}

it('loads the original closing supply for tracks deployed before quorum exceptions', async () => {
  const { state, readContract } = await load();
  expect(state).toMatchObject({ exceptions: [], total: 42n });
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({
    address: token, functionName: 'totalSupplyAt', args: [10n], blockNumber: 12n
  }));
});

it('keeps a legacy track available while its token still needs a closing supply proof', async () => {
  const { state, error } = await load(undefined, true);
  expect(error).toBe('');
  expect(state).toMatchObject({ exceptions: [], total: undefined });
});

it('surfaces RPC failures and explicit reverts when reading a track policy', async () => {
  expect((await load(new Error('RPC failed'))).error).toMatch(/RPC failed/);
  const revert = new ContractFunctionRevertedError({ abi: [], functionName: 'quorumExceptions', data: '0x12345678' });
  expect((await load(revert)).error).toMatch(/quorumExceptions/);
});
