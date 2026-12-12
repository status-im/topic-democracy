import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionZeroDataError, toHex } from 'viem';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));

function vetoScenario(readResult) {
  const [account, address, approval, veto, token] = [1, 2, 3, 4, 5].map(n => toHex(n, { size: 20 }));
  const transact = vi.fn();
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: toHex(blockNumber) }),
    readContract: async ({ address: track, functionName, blockNumber }) => {
      if (track === veto && functionName === 'result') return readResult(blockNumber);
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
  const selectVeto = () => fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value: 'veto' } });
  const vote = () => screen.queryByRole('button', { name: 'Vote approve' });
  return { show, transact, selectVeto, veto, vote };
}

it.each(['success', 'failure'])('keeps a one-block veto usable despite a late %s from block 48', async outcome => {
  const delayed = Promise.withResolvers();
  const { show, transact, selectVeto, veto, vote } = vetoScenario(block => block === 48n ? delayed.promise : 0);
  const { rerender } = render(show(48n));
  selectVeto();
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
    if (outcome === 'success') delayed.resolve(0);
    else delayed.reject(Error('Old RPC error'));
  });
  expect(summary.getByText('Your effective voter')).toBeTruthy();
  expect(vote()?.disabled).toBe(true);
});

it('keeps the known veto window when an older read fails before the latest one completes', async () => {
  const earlier = Promise.withResolvers(), latest = Promise.withResolvers();
  const { show, transact, selectVeto, veto, vote } = vetoScenario(block =>
    block === 48n ? earlier.promise : block === 49n ? latest.promise : 0);
  const { rerender } = render(show(47n));
  selectVeto();
  await screen.findByRole('button', { name: 'Vote approve' });
  await act(async () => rerender(show(48n)));
  await act(async () => rerender(show(49n)));
  expect(vote()?.disabled).toBe(false);
  await act(async () => earlier.reject(Error('Old RPC error')));
  expect(vote()?.disabled).toBe(false);
  await act(async () => fireEvent.click(vote()));
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ address: veto, functionName: 'voteDirect', args: [2] }));
  await act(async () => latest.reject(Error('Current RPC error')));
  expect(screen.getByText('Current RPC error')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry track lookup' })).toBeTruthy();
});
