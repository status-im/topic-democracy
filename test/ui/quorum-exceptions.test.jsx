import React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeErrorResult, encodeFunctionData, getAddress, toHex, zeroAddress, zeroHash } from 'viem';
import { governance, track } from '../../app/actions-ui/contracts.ts';
import { canFinalizeAt, useTrackState } from '../../app/actions-ui/TrackSummary.tsx';
import { checkClaimWindow, reviewExceptions } from '../../app/actions-ui/proofSnapshot.ts';
import { ProposedExceptions, readQuorumExceptions } from '../../app/actions-ui/QuorumExceptions.tsx';
import { ProposalForm } from '../../app/actions-ui/ProposalForm.tsx';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));

const democracy = toHex(1, { size: 20 });
const reserve = getAddress('0x' + 'a'.repeat(40));
const parse = text => {
  const form = new FormData();
  form.set('quorumExceptions', text);
  return readQuorumExceptions(form);
};

it('accepts a cleared list and normalizes repeated addresses before submission', () => {
  expect(parse('')).toEqual([]);
  expect(parse(` ${reserve},\n${reserve.toLowerCase()} ${democracy} `)).toEqual([reserve, democracy]);
  expect(() => parse(zeroAddress)).toThrow(/valid/);
  expect(() => parse('not an address')).toThrow(/valid/);
  const owners = Array.from({ length: 33 }, (_, i) => toHex(i + 1, { size: 20 }));
  expect(parse(owners.slice(0, 32).join(', '))).toHaveLength(32);
  expect(() => parse(owners.join(', '))).toThrow(/32/);
});

it('decodes the replacement list only for a call to the democracy itself', () => {
  const action = (destination, accounts) => <ProposedExceptions democracy={democracy} destination={destination}
    data={encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [accounts] })} />;
  const { rerender } = render(<dl>{action(democracy, [reserve])}</dl>);
  expect(screen.getByText(reserve)).toBeTruthy();
  rerender(<dl>{action(democracy, [])}</dl>);
  expect(screen.getByText('None')).toBeTruthy();
  rerender(<dl>{action(reserve, [democracy])}</dl>);
  expect(screen.queryByText('Proposed quorum exceptions')).toBeNull();
});

it('allows time for all excluded balance proofs before a whole-electorate assertion', async () => {
  const client = { readContract: async () => zeroHash };
  const ballot = { packed: { enrolled: false }, dispute: { reviewBlocks: 3600n, responseBlocks: 3600n, collateral: zeroAddress } };
  await expect(checkClaimWindow(client, democracy, ballot, '5', 20n, 2)).rejects.toThrow(/at least 6 blocks/);
  await checkClaimWindow(client, democracy, ballot, '6', 20n, 2);
});

const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function review() {
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  const submit = await screen.findByRole('button', { name: 'Submit proposal' });
  expect(submit.disabled).toBe(false);
  return submit;
}

function renderReplacement(current = [], delay = 4n, quorum = 2) {
  const root = { id: zeroHash, title: 'Root', democracy, stake: 0n, quorum, proposalFactory: reserve,
    startDelay: 3n, votingDelay: 7n, tabulationDelay: delay };
  const topics = [root, { ...root, id: '0x01', title: 'Finance' }, { ...root, id: '0x02', title: 'Long', tabulationDelay: delay + 1n },
    { ...root, democracy: reserve, title: 'Unrelated' }];
  const values = { token: reserve, bondAsset: reserve, isTopicAllowed: true, quorumExceptions: current, blockHashes: zeroHash, storageRoots: zeroHash,
    base: reserve, enrollmentRequired: false, reviewBlocks: 3600n, responseBlocks: 3600n, collateral: zeroAddress,
    totalSupplyAt: 104n, balanceOfAt: 21n };
  const readContract = vi.fn(async ({ functionName }) => {
    if (functionName === 'quorumExceptions' && values.legacy) throw new ContractFunctionZeroDataError({ functionName });
    return values[functionName];
  });
  const client = { readContract, getBlockNumber: async () => values.head ?? 20n, call: async () => ({}),
    getLogs: vi.fn(async () => values.created ?? []) };
  const publish = vi.fn(async () => ({ digest: zeroHash }));
  const transact = vi.fn(async () => ({ logs: [] }));
  useGovernance.mockReturnValue({ addresses: {}, chainId: 1, client, topics, currentBlock: 20n, account: reserve, storage: { publish }, transact });
  const form = () => <ProposalForm democracy={{ address: democracy, quorumExceptions: values.quorumExceptions }} topic={root} />;
  const { rerender } = render(form());
  change('Proposal name', 'Update reserves');
  change('Action', 'exceptions');
  return { readContract, values, topics, publish, transact, sync: () => rerender(form()) };
}

it('warns about short optimistic posting windows on the affected democracy before submitting a list change', async () => {
  const { readContract } = renderReplacement();
  change('Excluded accounts', reserve);
  await review();
  const warning = screen.getByRole('alert').textContent;
  expect(warning).toMatch(/optimistic/i);
  expect(warning).toMatch(/Root.*5 blocks/);
  expect(warning).toMatch(/Finance.*5 blocks/);
  expect(warning).not.toMatch(/Long|Unrelated/);
  change('Excluded accounts', '');
  await review();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(readContract.mock.calls.filter(([call]) => call.functionName === 'base')).toHaveLength(1);

  change('Action', 'advanced');
  change('Destination contract', democracy);
  change('Calldata', encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [[reserve, reserve]] }));
  await review();
  expect(screen.getByRole('alert').textContent).toBe(warning);
});

it('reviews uppercase advanced calldata as the same exception change and guards submission', async () => {
  const { values, publish, transact } = renderReplacement();
  change('Action', 'advanced');
  change('Destination contract', democracy);
  const data = encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [[reserve]] });
  change('Calldata', '0x' + data.slice(2).toUpperCase());
  const submit = await review();
  expect(screen.getByText('Proposed quorum exceptions').nextElementSibling.textContent).toBe(reserve);
  expect(screen.getByRole('alert').textContent).toMatch(/Root.*5 blocks/);
  values.quorumExceptions = [democracy];
  fireEvent.click(submit);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/exceptions changed/i));
  expect(publish).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
});

it('invalidates the review when a new topic needs a longer posting window', async () => {
  const { topics, sync } = renderReplacement([], 10n);
  change('Excluded accounts', reserve);
  await review();
  expect(screen.queryByRole('alert')).toBeNull();
  topics.push({ ...topics[0], id: '0x03', title: 'New topic', tabulationDelay: 4n });
  sync();
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/review.*again/i);
  await review();
  expect(screen.getByRole('alert').textContent).toMatch(/New topic.*5 blocks/);
});

it.each(['base', 'token', 'topic'])('rechecks the %s during publication of a replacement', async field => {
  const { values, topics, sync, publish, transact } = renderReplacement([], 10n);
  change('Excluded accounts', reserve);
  publish.mockImplementationOnce(async () => {
    if (field === 'topic') topics[1] = { ...topics[1], proposalFactory: democracy };
    else values[field] = democracy;
    sync();
    return { digest: zeroHash };
  });
  fireEvent.click(await review());
  expect((await screen.findByRole('alert')).textContent).toMatch(/review.*again/i);
  expect(transact).not.toHaveBeenCalled();
});

it.each(['implementation', 'factory', 'creation'])('detects a change in topic %s between directory scans', async reason => {
  const { values, publish, transact } = renderReplacement([], 10n, 1);
  change('Excluded accounts', reserve);
  const submit = await review();
  values.head = 21n;
  values.topicInfo = { proposalFactory: reason === 'factory' ? democracy : reserve };
  if (reason === 'implementation') values.base = democracy;
  if (reason === 'creation') values.created = [{ eventName: 'TopicCreated' }];
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toMatch(/review.*again/i);
  expect(publish).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
});

it('allows a reviewed replacement after an unrelated block', async () => {
  const { values, transact } = renderReplacement([], 10n, 1);
  change('Excluded accounts', reserve);
  const submit = await review();
  values.head = 21n;
  values.topicInfo = { proposalFactory: reserve };
  fireEvent.click(submit);
  await waitFor(() => expect(transact).toHaveBeenCalledOnce());
});

it.each([1, 2])('warns when a replacement still needs more time with an original list of length %i', async count => {
  renderReplacement([democracy, toHex(2, { size: 20 })].slice(0, count));
  change('Excluded accounts', reserve);
  await review();
  expect(screen.getByRole('alert').textContent).toMatch(/Root.*5 blocks/);
});

it.each([1, 2])('rejects inconsistent balances for a full electorate with quorum %i and allows a correction', async quorum => {
  const { readContract } = renderReplacement([], 10n, quorum);
  const owners = Array.from({ length: 5 }, (_, i) => toHex(i + 1, { size: 20 }));
  change('Excluded accounts', owners.join(','));
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceed.*supply/i);
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
  change('Excluded accounts', [...owners.slice(0, 4), owners[0]].join(','));
  await review();
  expect(readContract.mock.calls.filter(([q]) => q.functionName === 'balanceOfAt' && q.blockNumber === 20n)).toHaveLength(9);
});

function addTopic() {
  change('Action', 'topic');
  change('New topic name', 'Poll');
}

it('checks the full electorate even for a simple-majority topic with a long posting window', async () => {
  const owners = Array.from({ length: 5 }, (_, i) => toHex(i + 1, { size: 20 }));
  renderReplacement(owners, 10n);
  addTopic();
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceed.*supply/i);
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
});

it('rechecks a reviewed topic when the first exclusion extends its posting window', async () => {
  const { values, sync, publish, transact } = renderReplacement();
  addTopic();
  const submit = await review();
  values.quorumExceptions = [reserve];
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceptions changed/i);
  expect(publish).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
  sync();
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/at least 5 blocks/));
  change('Tabulation period (blocks)', '5');
  await review();
  values.quorumExceptions = [reserve, democracy];
  sync();
  expect(screen.getByRole('alert').textContent).toMatch(/exceptions changed/i);
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
});

it('still submits a new topic on a democracy without the exceptions getter', async () => {
  const { values, transact, sync } = renderReplacement();
  values.quorumExceptions = undefined;
  values.legacy = true;
  sync();
  addTopic();
  fireEvent.click(await review());
  await waitFor(() => expect(transact).toHaveBeenCalledOnce());
});

it('refreshes an untouched list, keeps edits and requires another review after an on-chain change', async () => {
  const { values, sync } = renderReplacement([reserve], 10n);
  const input = () => screen.getByLabelText('Excluded accounts');
  const added = toHex(2, { size: 20 });
  values.quorumExceptions = [reserve, added];
  sync();
  expect(input().value).toBe([reserve, added].join('\n'));
  change('Excluded accounts', '');
  await review();
  values.quorumExceptions = [added];
  sync();
  expect(input().value).toBe('');
  expect(screen.getByRole('alert').textContent).toMatch(/exceptions changed/i);
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
  await review();
  expect(screen.getByText('Current quorum exceptions').nextElementSibling.textContent).toBe(added);
  expect(screen.getByText('Proposed quorum exceptions').nextElementSibling.textContent).toBe('None');
});

it('checks the latest list before publishing even if the dashboard has not synced yet', async () => {
  const { values, publish, transact } = renderReplacement([reserve], 10n);
  change('Excluded accounts', '');
  const submit = await review();
  values.quorumExceptions = [reserve, democracy];
  fireEvent.click(submit);
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceptions changed/i);
  expect(publish).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
});

it.each(['exceptions', 'advanced'])('stops submission in %s mode if the list changes during publication', async mode => {
  const { values, publish, transact } = renderReplacement([reserve], 10n);
  if (mode === 'advanced') {
    change('Action', 'advanced');
    change('Destination contract', democracy);
    change('Calldata', encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [[]] }));
  } else change('Excluded accounts', '');
  publish.mockImplementationOnce(async () => {
    values.quorumExceptions = [reserve, democracy];
    return { digest: zeroHash };
  });
  fireEvent.click(await review());
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceptions changed/i);
  expect(transact).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Submit proposal' })).toBeNull();
});

it('skips enrolled ballots and distinguishes an unavailable factory from a short window', async () => {
  const topics = [{ proposalFactory: reserve, tabulationDelay: 4n, quorum: 2 }];
  const values = { token: reserve, blockHashes: zeroHash, storageRoots: zeroHash, base: reserve,
    enrollmentRequired: true, reviewBlocks: 3600n, responseBlocks: 3600n, collateral: zeroAddress };
  const client = { readContract: async ({ functionName }) => values[functionName] };
  expect((await reviewExceptions(client, democracy, topics, [reserve], 20n)).warnings).toEqual([]);
  client.readContract = async ({ functionName }) => {
    if (functionName === 'base') throw Error('RPC unavailable');
    return values[functionName];
  };
  await expect(reviewExceptions(client, democracy, topics, [reserve], 20n)).rejects.toThrow('RPC unavailable');
});

it.each([
  ['simple majority', 2, 20n, true],
  ['unused veto', 1, 0n, true],
  ['absolute majority with approvals', 1, 20n, false]
])('keeps ERC-20 track actions available for %s when excluded balances exceed supply', async (_, quorum, approves, canFinalize) => {
  const hash = toHex(1, { size: 32 });
  const client = {
    getBlock: async () => ({ hash }),
    readContract: async ({ functionName, args }) => {
      if (functionName === 'enrollmentRequired') throw new ContractFunctionZeroDataError({ functionName });
      if (functionName === 'quorumSupply') {
        const data = encodeErrorResult({ abi: track, errorName: 'InvalidQuorumSupply' });
        throw new ContractFunctionRevertedError({ abi: track, functionName, data });
      }
      if (functionName === 'results') return args[0] === 2 ? approves : 0n;
      return { token: democracy, asset: reserve, voteBlockEnd: 10n, tabulationBlockEnd: 15n, result: 0,
        quorum, quorumExceptions: [reserve], decimals: 0, symbol: 'V' }[functionName] ?? 0n;
    }
  };
  useGovernance.mockReturnValue({ addresses: {}, client, currentBlock: 20n, currentBlockHash: hash });
  const { result } = renderHook(() => useTrackState(democracy));
  await waitFor(() => expect(result.current.state || result.current.error).toBeTruthy());
  expect(result.current.error).toBe('');
  expect(result.current.state.total).toBeUndefined();
  expect(result.current.state.supplyError).toMatch(/excluded balances exceed/i);
  expect(canFinalizeAt(result.current.state, 21n)).toBe(canFinalize);
});

it.each([8, 1])('recovers from an expensive supply read with a batch size of %i', async size => {
  const proposal = { approval: toHex(3, { size: 20 }), veto: toHex(4, { size: 20 }) };
  const hash = toHex(1, { size: 32 });
  const owners = Array.from({ length: 8 }, (_, i) => toHex(i + 10, { size: 20 }));
  const transact = vi.fn();
  const client = {
    getBlock: async () => ({ hash }), getBlockNumber: async () => 21n,
    readContract: async ({ address, functionName, blockNumber }) => {
      if (['enrollmentRequired', 'asset'].includes(functionName)) throw new ContractFunctionZeroDataError({ functionName });
      const expensive = address === proposal.approval && blockNumber === 20n;
      if (expensive && functionName === 'quorumSupply') throw Error('Gas limit exceeded');
      return { voteBlockEnd: 10n, tabulationBlockEnd: 15n, results: 100n, result: 0, quorum: 1, token: democracy,
        quorumExceptions: owners, cachedExceptionCount: expensive ? 0n : 8n, quorumSupply: 100n, decimals: 0, symbol: 'V' }[functionName] ?? 0n;
    }
  };
  const show = currentBlock => {
    useGovernance.mockReturnValue({ addresses: {}, account: reserve, client, currentBlock, currentBlockHash: hash, transact });
    return <ProposalActions democracy={{ address: democracy }} proposal={proposal} verified />;
  };
  const { rerender } = render(show(20n));
  await screen.findByText(/Gas limit exceeded/);
  const finalize = () => screen.getByRole('button', { name: 'Finalize track' });
  expect(finalize().disabled).toBe(true);
  fireEvent.click(screen.getByText('Process excluded balances in batches'));
  if (size !== 8) fireEvent.change(screen.getByRole('combobox', { name: 'Accounts per batch' }), { target: { value: String(size) } });
  fireEvent.click(screen.getByRole('button', { name: 'Process next batch of excluded balances' }));
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({
    address: proposal.approval, functionName: 'cacheQuorumExceptions', args: [BigInt(size)]
  }));
  rerender(show(21n));
  await waitFor(() => expect(finalize().disabled).toBe(false));
  expect(screen.queryByText(/Gas limit exceeded/)).toBeNull();
  expect(screen.queryByText('Process excluded balances in batches')).toBeNull();
});
