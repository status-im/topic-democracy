import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { hashTypedData, toHex, zeroAddress, zeroHash } from 'viem';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { Phase } from '../../app/actions-ui/optimistic.ts';
import { useGovernance } from '../../app/governance.tsx';
import { ballot, Blank } from '../../utils/signedVote.ts';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
const [account, approval, veto, token, asset] = ['1', '2', '3', '4', '5'].map(digit => '0x' + digit.repeat(40));
const chainId = 31337;
const close = 10n;
const hash = block => toHex(block, { size: 32 });
const actions = () => <ProposalActions democracy={{ address: account }} proposal={{ approval, veto }} verified />;
const summary = () => within(screen.getByRole('heading', { name: 'Approval' }).closest('article'));

function mockTracks(head, { proven = false, voteMap = () => 0 } = {}) {
  const transact = vi.fn();
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: hash(blockNumber) }),
    getBlockNumber: async () => head,
    readContract: async ({ functionName, address, blockNumber }) => {
      if (functionName === 'voteMap') return address === approval ? voteMap(blockNumber) : 0;
      if (functionName === 'getVoteHash') return hashTypedData(ballot(chainId, address, Blank));
      return {
        blockStart: 1n, voteBlockEnd: close, signedRevealBlockEnd: close, tabulationBlockEnd: 12n, result: 0, results: 0n,
        delegation: account, token, quorum: 1, enrollmentRequired: true, enrolled: true, enrolledCount: 1n,
        asset, balancesSlot: 0n, totalSupplySlot: 1n, decimals: 0, symbol: 'TOK', totalSupplyAt: 6n,
        imageId: hash(1n), tallyProven: proven, batchCount: 2n, processedBatches: proven ? 1n : 0n,
        coveredWeight: 0n, unrepresented: 0n, countedHolders: 0n, reviewBlocks: 1n, responseBlocks: 1n,
        collateral: zeroAddress, assertionBond: 100n, challengeBond: 20n, treasury: account, recoveryBlock: 7213n,
        phase: proven ? Phase.Proven : Phase.Open, claimId: zeroHash, snapshotHash: proven ? hash(close) : zeroHash,
        credits: 0n, unfinishedCancellationBlock: 0n
      }[functionName];
    }
  };
  function update(block) {
    head = block;
    useGovernance.mockReturnValue({ currentBlock: head, currentBlockHash: hash(head), chainId, account, addresses: {}, client, transact });
  }
  update(head);
  return { transact, update };
}

it('keeps an accepted tally visible and retries a pruned closing ballot without using partial replay', async () => {
  const voteMap = vi.fn().mockRejectedValueOnce(Error('Historical state pruned')).mockResolvedValue(Blank);
  mockTracks(close + 3n, { proven: true, voteMap });
  render(actions());
  const panel = summary();
  await panel.findByText('Validity proof accepted');
  expect(panel.getByText('Your recorded ballot').nextElementSibling.textContent).toMatch(/unavailable.*block 10/i);
  expect(panel.queryByText('Your effective voter')).toBeNull();
  fireEvent.click(panel.getByRole('button', { name: 'Retry ballot lookup' }));
  await panel.findByText('Blank');
  expect(panel.getByText('Your recorded ballot').nextElementSibling.textContent).toBe('Blank');
  expect(voteMap.mock.calls).toEqual([[close], [close]]);
});

it('shows live adapter supply at close but requires a historical read to assert enrolled blanks', async () => {
  const { transact, update } = mockTracks(close);
  const { rerender } = render(actions());
  await screen.findByRole('button', { name: 'Post bonded tally' });
  expect(summary().getByText('Voting supply at block 10').nextElementSibling.textContent).toBe('6 TOK');
  const fill = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const label of ['Approve', 'Reject', 'Conflict', 'Blank', 'Unrepresented']) fill(label + ' total', label === 'Blank' ? '6' : '0');
  fill('Eligible weight total', '6');
  fill('Evidence location', 'ipfs://blank');
  const post = () => fireEvent.click(screen.getByRole('button', { name: 'Post bonded tally' }));
  post();
  expect(transact).not.toHaveBeenCalled();
  expect((await screen.findByRole('alert')).textContent).toMatch(/Prove the closing supply/);
  update(close + 1n);
  rerender(actions());
  await screen.findByText(/reaches or exceeds the closing supply of 6/);
  post();
  await screen.findByText(/Tally asserted/);
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'assertTally', address: approval }));
});
