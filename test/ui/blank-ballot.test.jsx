import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { hashTypedData, keccak256, sha256, zeroHash } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BallotExchange } from '../../app/actions-ui/BallotExchange.tsx';
import { makeFile } from '../../app/actions-ui/ballotFiles.ts';
import { findBallotReceipt, packBallots } from '../../app/actions-ui/packedInbox.ts';
import { useGovernance } from '../../app/governance.tsx';
import { ballot } from '../../utils/signedVote.ts';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const proposal = '0x' + '1'.repeat(40);
const mode = { enrollmentRequired: false, proofEnabled: true };
function upload(label, data) {
  const file = { size: 2048, text: async () => JSON.stringify(data) };
  fireEvent.change(screen.getByLabelText(label), { target: { files: [file] } });
}

async function mixedBatch() {
  const chainId = 31337;
  const votes = await Promise.all([4, 2].map(async choice => {
    const voter = privateKeyToAccount(generatePrivateKey());
    return { voter: voter.address, choice, signature: await voter.signTypedData(ballot(chainId, proposal, choice)) };
  }));
  const records = packBallots(votes);
  const bodyHash = keccak256(records);
  const logs = [{ address: proposal, blockNumber: 12n, blockHash: bodyHash, args: { records, bodyHash, batch: 0n } }];
  const client = {
    getChainId: async () => chainId,
    getBlock: async ({ blockNumber = 15n }) => ({ number: blockNumber, hash: bodyHash }),
    getContractEvents: vi.fn(async () => logs),
    readContract: vi.fn(async ({ functionName }) => ({
      blockStart: 10n, voteBlockEnd: 20n, batchCount: 1n, batchHash: bodyHash,
      getVoteHash: client.legacy ? zeroHash : hashTypedData(ballot(chainId, proposal, 4))
    })[functionName])
  };
  const sign = vi.fn(), transact = vi.fn();
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn());
  useGovernance.mockReturnValue({ client, chainId, currentBlock: 11n, account: votes[0].voter, sign, transact, relayerUrl: 'https://relay.test/' });
  const exchange = enabled => <BallotExchange proposal={proposal} mode={mode} voting verified blankEnabled={enabled} />;
  const { rerender } = render(exchange(true));
  fireEvent.click(screen.getByText('Portable signed ballots'));
  upload('Import ballot files', makeFile(chainId, proposal, votes));
  await screen.findByText('2 verified ballots in this batch.');
  fireEvent.change(screen.getByLabelText('Ballot choice'), { target: { value: '4' } });
  return { client, votes, sign, transact, download, logs, showSupport: enabled => rerender(exchange(enabled)) };
}

it('checks blank support at the receipt anchor even when a legacy batch includes the exact signed bytes', async () => {
  const { client, votes: [blank, approve] } = await mixedBatch();
  client.legacy = true;
  await expect(findBallotReceipt(client, proposal, blank)).rejects.toThrow(/does not accept blank votes/);
  expect(client.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'getVoteHash', blockNumber: 15n, args: [4] }));
  expect((await findBallotReceipt(client, proposal, approve, 0n)).match.record).toBe(1);
});

it('drops stale confirmation and requires a new choice when the same address loses blank support', async () => {
  const { showSupport } = await mixedBatch();
  fireEvent.click(screen.getByText('Check ballot inclusion'));
  await screen.findByText(/Ballot confirmed in batch 0, record 0/);
  showSupport(false);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText('Ballot choice').value).toBe('');
  expect(screen.getByText('Sign ballot file').disabled).toBe(true);
  expect(screen.getByText('Sign and send to relayer').disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Ballot choice'), { target: { value: '1' } });
  expect(screen.getByText('Sign ballot file').disabled).toBe(false);
  showSupport(true);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('2 distinct ballots')).toBeTruthy();
});

it('discards an in-flight receipt even if blank support returns before lookup completes', async () => {
  const { client, logs, showSupport } = await mixedBatch();
  const pending = Promise.withResolvers();
  client.getContractEvents.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByText('Check ballot inclusion'));
  await waitFor(() => expect(client.getContractEvents).toHaveBeenCalled());
  showSupport(false);
  showSupport(true);
  await act(async () => pending.resolve(logs));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByLabelText('Ballot choice').value).toBe('4');
  expect(screen.getByText('Sign ballot file').disabled).toBe(false);
});

it('rechecks blank support before signing, relaying and publishing while the dashboard is stale', async () => {
  const { client, sign, transact } = await mixedBatch();
  client.legacy = true;
  for (const name of ['Sign ballot file', 'Sign and send to relayer', 'Send ballots to relayer', 'Publish selected ballot', 'Publish ballots to inbox']) {
    fireEvent.click(screen.getByText(name));
    expect((await screen.findByRole('alert')).textContent).toMatch(/does not accept blank votes/);
  }
  expect(sign).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('rechecks before exporting or relaying a blank signature after a wallet prompt', async () => {
  const { client, sign, votes, download } = await mixedBatch();
  sign.mockImplementation(async () => { client.legacy = true; return votes[0].signature; });
  fireEvent.click(screen.getByText('Sign and send to relayer'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/does not accept blank votes/);
  expect(sign).toHaveBeenCalledOnce();
  expect(download).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('discards a pending wallet signature if the implementation changes and changes back', async () => {
  const { sign, votes, download, showSupport } = await mixedBatch();
  const pending = Promise.withResolvers();
  sign.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByText('Sign and send to relayer'));
  await waitFor(() => expect(sign).toHaveBeenCalledOnce());
  showSupport(false);
  showSupport(true);
  await act(async () => pending.resolve(votes[0].signature));
  await waitFor(() => expect(screen.getByText('Sign ballot file').closest('fieldset').disabled).toBe(false));
  expect(download).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole('status')).toBeNull();
});

it('checks blank support again at the mined block before reporting publication', async () => {
  const { client, transact, download } = await mixedBatch();
  transact.mockImplementation(async () => {
    client.legacy = true;
    return { blockNumber: 16n, blockHash: zeroHash, logs: [] };
  });
  fireEvent.click(screen.getByText('Publish ballots to inbox'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/does not accept blank votes/);
  expect(client.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'getVoteHash', blockNumber: 16n }));
  expect(download).not.toHaveBeenCalled();
});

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
