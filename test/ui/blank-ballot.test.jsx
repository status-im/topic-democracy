import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { sha256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BallotExchange } from '../../app/actions-ui/BallotExchange.tsx';
import { makeFile } from '../../app/actions-ui/ballotFiles.ts';
import { useGovernance } from '../../app/governance.tsx';
import { ballot } from '../../utils/signedVote.ts';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
const proposal = '0x' + '1'.repeat(40);
const mode = { enrollmentRequired: false, proofEnabled: true };
function upload(label, data) {
  const file = { size: 2048, text: async () => JSON.stringify(data) };
  fireEvent.change(screen.getByLabelText(label), { target: { files: [file] } });
}

it('keeps blank votes and new receipts out of older packed tracks', async () => {
  const voter = privateKeyToAccount(generatePrivateKey());
  const chainId = 31337;
  const signature = await voter.signTypedData(ballot(chainId, proposal, 4));
  useGovernance.mockReturnValue({ chainId, account: voter.address });
  render(<BallotExchange proposal={proposal} mode={mode} voting verified blankEnabled={false} />);
  fireEvent.click(screen.getByText('Portable signed ballots'));
  expect(screen.queryByRole('option', { name: 'Blank' })).toBeNull();
  expect(screen.queryByLabelText('Submit tally receipt')).toBeNull();
  upload('Import ballot files', makeFile(chainId, proposal, [{ choice: 4, voter: voter.address, signature }]));
  expect((await screen.findByRole('alert')).textContent).toMatch(/does not accept blank votes/);
  expect(screen.getByRole('button', { name: 'Publish ballots to inbox' }).disabled).toBe(true);
});

it('checks a six-total receipt against the track journal before submitting blank weight', async () => {
  const journal = '0x' + '0a'.repeat(512);
  const seal = '0x' + 'ab'.repeat(260);
  const imageId = '0x' + '11'.repeat(32);
  const totals = ['1', '2', '3', '4', '5', '15'];
  const transact = vi.fn();
  const readContract = vi.fn(async ({ functionName }) => ({
    voteBlockEnd: 10n, imageId, snapshotHash: '0x' + '22'.repeat(32), journalDigest: sha256(journal)
  })[functionName]);
  useGovernance.mockReturnValue({ currentBlock: 12n, account: proposal, client: { readContract }, transact });
  render(<BallotExchange proposal={proposal} mode={mode} canCount verified blankEnabled />);
  fireEvent.click(screen.getByText('Portable signed ballots'));
  upload('Submit tally receipt', { seal, imageId, journal: journal.slice(0, -64), totals: totals.slice(1) });
  expect((await screen.findByRole('alert')).textContent).toMatch(/topic-prover/);
  expect(transact).not.toHaveBeenCalled();
  upload('Submit tally receipt', { seal, imageId, journal, totals });
  await screen.findByRole('status');
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'journalDigest', args: [totals.map(BigInt)] }));
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'submitTallyProof', args: [seal, ...totals.map(BigInt)] }));
});
