import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { toHex } from 'viem';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { useTrackState } from '../../app/actions-ui/TrackSummary.tsx';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
vi.mock('../../app/actions-ui/TrackSummary.tsx', async original => ({
  ...await original(), useTrackState: vi.fn(), TrackSummary: () => null
}));

const [alice, bob, address, approval, veto, first, second] = [1, 2, 3, 4, 5, 6, 7].map(n => toHex(n, { size: 20 }));
const parameter = { tracks: [first, second], values: [1, 2].map(n => toHex(n, { size: 32 })) };
const props = { democracy: { address }, proposal: { approval, veto, parameter }, verified: true };

function setup() {
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: toHex(blockNumber) }),
    readContract: async ({ functionName }) => {
      if (functionName === 'unfinishedCancellationBlock') return 7300n;
      if (functionName === 'result') return 0;
      if (functionName === 'results') return 0n;
      throw Error(functionName);
    }
  };
  const transact = vi.fn();
  function show(block, account) {
    useGovernance.mockReturnValue({ account, client, transact, currentBlock: block, currentBlockHash: toHex(block), addresses: {} });
    useTrackState.mockImplementation(track => ({ state: {
      start: 1n, end: 50n, last: 99n, revealEnd: 99n, token: address, quorum: 2,
      result: block < 100n ? 0 : track === approval ? 2 : track === veto ? 1 : 0
    } }));
    return <ProposalActions {...props} />;
  }
  return { show, transact };
}

it('keeps a pending cancellation locked across block updates and reports its outcome', async () => {
  const { show, transact } = setup();
  const pending = Promise.withResolvers();
  transact.mockReturnValue(pending.promise);
  const { rerender } = render(show(7300n, alice));
  const cancel = () => screen.getByRole('button', { name: 'Cancel unfinished proposal' });
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel unfinished proposal' }));
  expect(cancel().disabled).toBe(true);
  await act(async () => rerender(show(7301n, alice)));
  fireEvent.click(cancel());
  expect(transact).toHaveBeenCalledTimes(1);
  await act(async () => pending.reject(Error('Wallet declined cancellation')));
  expect(screen.getByRole('alert').textContent).toContain('Wallet declined cancellation');
  expect(cancel().disabled).toBe(false);
});

it('clears the previous voter’s confirmation when another account views the same option', async () => {
  const { show, transact } = setup();
  const { rerender } = render(show(10n, alice));
  fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value: 'option-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Vote approve' }));
  await screen.findByText('Approval vote recorded.');
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ address: second, functionName: 'voteDirect' }));
  rerender(show(10n, undefined));
  rerender(show(10n, bob));
  expect(screen.queryByText('Approval vote recorded.')).toBeNull();
  expect(transact).toHaveBeenCalledTimes(1);
});

it('keeps the ballot panel and selected choice when a collector connects a wallet', async () => {
  const { show } = setup();
  const { rerender } = render(show(10n, undefined));
  fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value: 'option-0' } });
  fireEvent.click(screen.getByText('Portable signed ballots'));
  fireEvent.change(screen.getByLabelText('Ballot choice'), { target: { value: '1' } });
  await act(async () => rerender(show(10n, alice)));
  expect(screen.getByText('Portable signed ballots').closest('details').open).toBe(true);
  expect(screen.getByLabelText('Ballot choice').value).toBe('1');
});

it('hides a vote receipt that arrives after the wallet changes', async () => {
  const { show, transact } = setup();
  const pending = Promise.withResolvers();
  transact.mockReturnValue(pending.promise);
  const { rerender } = render(show(10n, alice));
  fireEvent.click(screen.getByRole('button', { name: 'Vote approve' }));
  rerender(show(10n, bob));
  await act(async () => pending.resolve());
  expect(screen.queryByText('Approval vote recorded.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Vote approve' }).disabled).toBe(false);
});
