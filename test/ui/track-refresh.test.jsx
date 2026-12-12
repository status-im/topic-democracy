import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionZeroDataError, toHex } from 'viem';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));

it.each(['success', 'failure'])('keeps a one-block veto usable despite a late %s from block 48', async outcome => {
  const [account, address, approval, veto, token] = [1, 2, 3, 4, 5].map(n => toHex(n, { size: 20 }));
  const delayed = Promise.withResolvers();
  const transact = vi.fn();
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: toHex(blockNumber) }),
    readContract: async ({ address: track, functionName, blockNumber }) => {
      if (track === veto && functionName === 'blockStart' && blockNumber === 48n) return delayed.promise;
      if (functionName === 'enrollmentRequired' || functionName === 'asset') {
        throw new ContractFunctionZeroDataError({ functionName });
      }
      const fields = {
        blockStart: track === veto ? 50n : 1n, voteBlockEnd: 50n, signedRevealBlockEnd: 51n, tabulationBlockEnd: 51n,
        delegation: address, token, quorum: 2, decimals: 0, symbol: 'Token', result: 0, results: 0n,
        unfinishedCancellationBlock: 0n, totalSupplyAt: 100n, voteMap: 2
      };
      if (!(functionName in fields)) throw Error(functionName);
      return fields[functionName];
    }
  };
  function show(currentBlock) {
    useGovernance.mockReturnValue({ account, client, transact, addresses: {}, currentBlock, currentBlockHash: toHex(currentBlock), chainRevision: 1 });
    return <ProposalActions democracy={{ address }} proposal={{ approval, veto }} verified />;
  }
  const { rerender } = render(show(48n));
  fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value: 'veto' } });
  const vote = () => screen.queryByRole('button', { name: 'Vote approve' });
  expect(vote()).toBeNull();

  // Block 49 is the only opportunity to submit a transaction for inclusion at 50.
  await act(async () => rerender(show(49n)));
  expect(vote()?.disabled).toBe(false);
  await act(async () => fireEvent.click(vote()));
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ address: veto, functionName: 'voteDirect', args: [2], blockTag: 'pending' }));
  await act(async () => rerender(show(50n)));
  expect(vote()?.disabled).toBe(true);
  const summary = within(screen.getByRole('heading', { name: 'Veto' }).closest('article'));
  expect(summary.getByText('Your effective voter')).toBeTruthy();
  await act(async () => {
    if (outcome === 'success') delayed.resolve(50n);
    else delayed.reject(Error('Old RPC error'));
  });
  expect(summary.getByText('Your effective voter')).toBeTruthy();
  expect(vote()?.disabled).toBe(true);
});
