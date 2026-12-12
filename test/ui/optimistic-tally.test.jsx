import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { zeroAddress, zeroHash } from 'viem';
import { OptimisticTally } from '../../app/actions-ui/OptimisticTally.tsx';
import { Phase } from '../../app/actions-ui/optimistic.ts';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
const [account, track, token] = ['1', '2', '3'].map(digit => '0x' + digit.repeat(40));
const policy = { collateral: token, assertionBond: 100n, challengeBond: 20n, treasury: account,
  reviewBlocks: 1n, responseBlocks: 1n, recoveryBlock: 7212n };
const state = { phase: Phase.Open, credit: 0n, allowance: 0n, snapshotHash: zeroHash };

it('allows a single approval but not a reset and approval with only one assertion block and one review block left', () => {
  useGovernance.mockReturnValue({ currentBlock: 265n, account });
  const props = { track, policy, end: 10n, verified: true };
  const { rerender } = render(<OptimisticTally {...props} state={state} />);
  expect(screen.queryByText('Prepare to challenge')).not.toBeNull();
  rerender(<OptimisticTally {...props} state={{ ...state, allowance: 1n }} />);
  expect(screen.queryByText('Prepare to challenge')).toBeNull();
  expect(screen.queryByText('Clear previous dispute allowance')).toBeNull();
  rerender(<OptimisticTally {...props} state={{ ...state, allowance: 100n }} />);
  expect(screen.getByRole('button', { name: 'Post bonded tally' }).disabled).toBe(false);
});

it('allows a funded or native challenge in the last review block, when another approval no longer fits', () => {
  useGovernance.mockReturnValue({ currentBlock: 266n, account });
  const claim = { id: zeroHash, reviewEnd: 267n, asserter: account, assertionReviewer: account,
    challenger: zeroAddress, evidence: 'ipfs://tally', totals: [0n, 0n, 0n, 0n, 0n] };
  const asserted = { ...state, phase: Phase.Asserted, claim };
  const props = { track, policy, end: 10n, verified: true };
  const { rerender } = render(<OptimisticTally {...props} state={asserted} />);
  expect(screen.queryByText('Approve dispute bond')).toBeNull();
  const post = () => screen.getByRole('button', { name: 'Post bonded challenge' });
  rerender(<OptimisticTally {...props} state={{ ...asserted, allowance: 20n }} />);
  expect(post().disabled).toBe(false);
  rerender(<OptimisticTally {...props} policy={{ ...policy, collateral: zeroAddress }} state={asserted} />);
  expect(post().disabled).toBe(false);
});
