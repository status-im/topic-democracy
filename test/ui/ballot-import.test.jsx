import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { toHex } from 'viem';
import { useGovernance } from '../../app/governance.tsx';
import { BallotExchange, useBallotBatch } from '../../app/actions-ui/BallotExchange.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));

const [alice, bob, proposal] = [1, 2, 3].map(n => toHex(n, { size: 20 }));
const files = () => screen.getByLabelText('Import ballot files');
const signButton = () => screen.getByRole('button', { name: 'Sign ballot file' });

function Exchange() {
  const batch = useBallotBatch();
  return <BallotExchange batch={batch} proposal={proposal} voting verified tabulating={false} canCount={false} />;
}

function openExchange(initialAccount, sign) {
  function show(account, chainRevision = 1) {
    useGovernance.mockReturnValue({ account, chainId: 1, chainRevision, sign });
    return <Exchange />;
  }
  const { rerender } = render(show(initialAccount));
  fireEvent.click(screen.getByText('Portable signed ballots'));
  return (account, revision) => rerender(show(account, revision));
}

it('reports an invalid batch when the collector connects a wallet during import', async () => {
  const update = openExchange();
  const pending = Promise.withResolvers();
  const file = { size: 2, text: () => pending.promise };
  fireEvent.change(files(), { target: { files: [file] } });
  update(alice);
  expect(signButton().matches(':disabled')).toBe(true);
  await act(async () => pending.resolve('{}'));
  expect(signButton().matches(':disabled')).toBe(false);
  expect(screen.getByRole('alert').textContent).toContain('Ballot file must match');
  update(alice, 2);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps an outstanding signature locked and shows its refusal only to the signer', async () => {
  const pending = Promise.withResolvers();
  const sign = vi.fn(() => pending.promise);
  const update = openExchange(alice, sign);
  fireEvent.click(signButton());
  expect(sign).toHaveBeenCalledOnce();
  update(bob);
  expect(files().matches(':disabled')).toBe(true);
  await act(async () => pending.reject(Error('Signature declined by Alice')));
  expect(files().matches(':disabled')).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
  update(alice);
  expect(screen.getByRole('alert').textContent).toBe('Signature declined by Alice');
});
