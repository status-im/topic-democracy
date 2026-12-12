import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionRevertedError, encodeAbiParameters, parseAbiParameters, toFunctionSelector, toHex, zeroHash } from 'viem';
import { useGovernance } from '../../app/governance.tsx';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { useTrackState } from '../../app/actions-ui/TrackSummary.tsx';
import { Phase } from '../../app/actions-ui/optimistic.ts';
import { viewWeightAbi } from '../../app/actions-ui/viewWeight.ts';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
vi.mock('../../app/actions-ui/TrackSummary.tsx', async original => ({
  ...await original(), useTrackState: vi.fn(), TrackSummary: () => null
}));

const [account, address, approval, veto, first, second, token, asset] = [1, 2, 3, 4, 5, 6, 7, 8].map(n => toHex(n, { size: 20 }));
const word = n => toHex(n, { size: 32 });
const proofHolder = toHex(16, { size: 20 });
const parameter = { tracks: [first, second], values: [word(1), word(2)] };
const choose = value => fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value } });

async function loadReceipt() {
  const journal = encodeAbiParameters(parseAbiParameters('uint256,address,address,uint256,bytes32,address,bool,uint256'),
    [1n, token, asset, 50n, word(50), proofHolder, false, 10n]);
  const json = JSON.stringify({ journal, imageId: word(1), seal: '0x1234' });
  const file = { size: json.length, text: async () => json };
  await act(async () => { fireEvent.change(screen.getByLabelText('ERC-20 view receipt'), { target: { files: [file] } }); });
}

it.each([
  ['Count closing weight', 'countHolders', first, [[account]]],
  ['Approve dispute bond', 'approve', asset, [first, 100n]],
  ['Submit ERC-20 view receipt', 'submitWeight', token, [50n, proofHolder, false, 10n, '0x1234']]
])('keeps the pending “%s” request and refusal on its original option', async (name, functionName, destination, args) => {
  const receipt = functionName === 'submitWeight';
  const pending = Promise.withResolvers();
  const transact = vi.fn(() => pending.promise);
  const client = {
    getChainId: async () => 1, getBlockNumber: async () => 52n,
    getBlock: async ({ blockNumber }) => ({ hash: word(blockNumber) }),
    readContract: async ({ functionName }) => {
      if (functionName === 'balanceOfAt') throw new ContractFunctionRevertedError({
        abi: viewWeightAbi, functionName, data: toFunctionSelector('MissingWeight()')
      });
      return { voteBlockEnd: 50n, blockHashes: word(50), result: 0, results: 0n, unfinishedCancellationBlock: receipt ? 0n : 7300n }[functionName];
    }
  };
  useGovernance.mockReturnValue({ account, client, transact, addresses: {}, chainId: 1, currentBlock: 52n, currentBlockHash: word(52), chainRevision: 1 });
  const mode = receipt ? { asset, view: { asset, verifier: address, imageId: word(1) } } : {
    enrollment: true, proofEnabled: true, progress: { batches: 0n, replayed: 0n, counted: 0n, enrolled: 1n },
    optimistic: { phase: Phase.Open, credit: 0n, allowance: 0n, snapshotHash: zeroHash },
    optimisticPolicy: { collateral: asset, assertionBond: 100n, challengeBond: 20n, treasury: account,
      reviewBlocks: 5n, responseBlocks: 5n, recoveryBlock: 7300n }
  };
  useTrackState.mockReturnValue({ state: { token, start: 1n, end: 50n, last: 99n, result: 0, quorum: 2, ...mode } });
  await act(async () => { render(<ProposalActions democracy={{ address }} proposal={{ approval, veto, parameter }} verified />); });
  choose('option-0');
  if (functionName === 'countHolders') fireEvent.click(screen.getByText('Portable signed ballots'));
  if (receipt) await loadReceipt();
  const button = () => screen.getByRole('button', { name });
  // A new file must not replace a receipt while the wallet is still deciding its submission.
  const locked = () => (receipt ? screen.getByLabelText('ERC-20 view receipt') : button()).matches(':disabled');
  await act(async () => { button().click(); });
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ functionName, address: destination, args }));
  expect(locked()).toBe(true);
  choose('option-1');
  choose('option-0');
  expect.soft(locked()).toBe(true);
  choose('option-1');
  await act(async () => pending.reject(Error('Wallet declined option 1')));
  expect(screen.queryByRole('alert')).toBeNull();
  choose('option-0');
  expect(screen.queryByRole('alert')?.textContent).toBe('Wallet declined option 1');
  expect(locked()).toBe(false);
  if (receipt) {
    expect(screen.getByLabelText('Voter or token holder').value.toLowerCase()).toBe(proofHolder);
    expect(button().disabled).toBe(false);
    choose('option-1');
    expect(screen.getByLabelText('Voter or token holder').value).toBe('');
    expect(button().disabled).toBe(true);
  }
});

it('continues a partial recount with the original holder and batch after switching options', async () => {
  const holder = toHex(9, { size: 20 });
  const pending = Promise.withResolvers();
  const transact = vi.fn(() => pending.promise);
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: word(blockNumber) }),
    readContract: async ({ functionName }) => ({
      voteBlockEnd: 50n, result: 0, results: 0n, unfinishedCancellationBlock: 7300n, counted: false
    })[functionName]
  };
  useGovernance.mockReturnValue({ account, client, transact, addresses: {}, chainId: 1, currentBlock: 52n, currentBlockHash: word(52), chainRevision: 1 });
  useTrackState.mockReturnValue({ state: {
    token, start: 1n, end: 50n, last: 99n, result: 0, quorum: 2, enrollment: true,
    progress: { batches: 4n, replayed: 4n, counted: 0n, enrolled: 2n }
  } });
  await act(async () => { render(<ProposalActions democracy={{ address }} proposal={{ approval, veto, parameter }} verified />); });
  const count = () => screen.getByRole('button', { name: 'Count closing weight' }).click();
  choose('option-0');
  fireEvent.click(screen.getByText('Portable signed ballots'));
  fireEvent.change(screen.getByLabelText('Holder address'), { target: { value: holder } });
  fireEvent.change(screen.getByLabelText('Batch to process'), { target: { value: '3' } });
  await act(async () => count());
  const expected = expect.objectContaining({ address: first, functionName: 'countHolders', args: [[holder]] });
  expect(transact).toHaveBeenNthCalledWith(1, expected);

  choose('option-1');
  fireEvent.click(screen.getByText('Portable signed ballots'));
  expect(screen.getByLabelText('Holder address').value).toBe('');
  expect(screen.getByLabelText('Batch to process').value).toBe('0');
  // Long delegation paths require another transaction for the same holder.
  await act(async () => pending.resolve());
  expect(screen.queryByText(/Continue counting this holder/)).toBeNull();
  choose('option-0');
  expect(screen.getByText(/Continue counting this holder/)).toBeTruthy();
  expect.soft(screen.getByLabelText('Batch to process').value).toBe('3');
  await act(async () => count());
  expect(transact).toHaveBeenNthCalledWith(2, expected);
});
