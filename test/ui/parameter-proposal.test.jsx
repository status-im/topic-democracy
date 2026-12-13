import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ContractFunctionZeroDataError, toHex, zeroHash } from 'viem';
import { ProposalActions } from '../../app/actions-ui/ProposalActions.tsx';
import { ProposalForm } from '../../app/actions-ui/ProposalForm.tsx';
import { useTrackState } from '../../app/actions-ui/TrackSummary.tsx';
import { useGovernance } from '../../app/governance.tsx';

vi.mock('../../app/governance.tsx', () => ({ useGovernance: vi.fn() }));
vi.mock('../../app/actions-ui/TrackSummary.tsx', async original => ({
  ...await original(), useTrackState: vi.fn(), TrackSummary: () => null
}));

const [alice, bob, address, approval, veto, first, second] = [1, 2, 3, 4, 5, 6, 7].map(n => toHex(n, { size: 20 }));
const parameter = { tracks: [first, second], values: [1, 2].map(n => toHex(n, { size: 32 })) };
const props = { democracy: { address }, proposal: { approval, veto, parameter }, verified: true };

async function showForm(probe, missingMethod) {
  const topic = { id: zeroHash, democracy: address, title: 'Root', stake: 0n, quorum: 2, startDelay: 1n,
    votingDelay: 5n, tabulationDelay: 12n, proposalFactory: first, approveDelegation: approval };
  const client = { getBlockNumber: async () => 10n, readContract: async ({ functionName }) => {
    if (functionName === 'MAX_PARAMETER_CHOICES') return probe();
    if (functionName === missingMethod) throw new ContractFunctionZeroDataError({ functionName });
    if (functionName === 'bondAsset' || functionName === 'token') return address;
    if (functionName === 'base') return second;
    if (functionName === 'predictInstanceAddress') return veto;
  }, simulateContract: vi.fn(async ({ functionName }) => {
    if (functionName === missingMethod) throw new ContractFunctionZeroDataError({ functionName });
    return { result: veto };
  }) };
  function form(proposalFactory) {
    const current = { ...topic, proposalFactory };
    useGovernance.mockReturnValue({ account: alice, addresses: {}, topics: [current], client });
    return <ProposalForm democracy={{ address }} topic={current} />;
  }
  let view;
  await act(async () => { view = render(form(first)); });
  return { client, replaceFactory: factory => view.rerender(form(factory)) };
}

it('lets the proposer retry a failed parameter lookup without reopening the form', async () => {
  const probe = vi.fn().mockRejectedValueOnce(Error('RPC offline')).mockResolvedValue(8n);
  const { client } = await showForm(probe);
  expect(screen.queryByRole('option', { name: 'Choose a parameter' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry parameter lookup' }));
  await screen.findByRole('option', { name: 'Choose a parameter' });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(client.simulateContract).toHaveBeenCalledWith(expect.objectContaining({
    address: first, account: address, functionName: 'newInstance', blockNumber: 10n
  }));
  expect(screen.queryByRole('button', { name: 'Retry parameter lookup' })).toBeNull();
});

it('omits parameter controls on a legacy democracy without the getter', async () => {
  const probe = vi.fn().mockRejectedValue(new ContractFunctionZeroDataError({ functionName: 'MAX_PARAMETER_CHOICES' }));
  await showForm(probe);
  expect(probe).toHaveBeenCalledOnce();
  expect(screen.queryByRole('option', { name: 'Choose a parameter' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry parameter lookup' })).toBeNull();
});

it.each(['predictInstanceAddress', 'newInstance'])('omits parameter controls if the topic factory lacks %s', async method => {
  await showForm(() => 8n, method);
  expect(screen.queryByRole('option', { name: 'Choose a parameter' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Advanced calldata' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry parameter lookup' })).toBeNull();
});

it('rechecks the selected action when the topic changes to a fixed-only factory', async () => {
  const { client, replaceFactory } = await showForm(() => 8n);
  const select = screen.getByRole('combobox', { name: 'Action' });
  fireEvent.change(select, { target: { value: 'parameter' } });
  const review = () => screen.getByRole('button', { name: 'Review proposal' });
  expect(review().disabled).toBe(false);
  client.simulateContract.mockRejectedValueOnce(new ContractFunctionZeroDataError({ functionName: 'newInstance' }));
  await act(async () => replaceFactory(bob));
  expect(client.simulateContract).toHaveBeenLastCalledWith(expect.objectContaining({ address: bob }));
  expect(review().disabled).toBe(true);
  fireEvent.change(select, { target: { value: 'advanced' } });
  expect(review().disabled).toBe(false);
  expect(screen.queryByRole('option', { name: 'Choose a parameter' })).toBeNull();
});

it.each(['setLimit()', 'setLimit(uint256,bool)', 'setLimit(uint256[])'])(
  'rejects parameter function signature %s before simulation', async signature => {
    const { client } = await showForm(() => 8n);
    client.simulateContract.mockClear();
    fireEvent.change(screen.getByLabelText('Proposal name'), { target: { value: 'Invalid parameter action' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Action' }), { target: { value: 'parameter' } });
    fireEvent.change(screen.getByLabelText('Destination contract'), { target: { value: address } });
    fireEvent.change(screen.getByLabelText('Function signature claim'), { target: { value: signature } });
    fireEvent.change(screen.getByLabelText('Allowed values'), { target: { value: '1\n2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/function signature/);
    expect(client.simulateContract).not.toHaveBeenCalled();
  }
);

function setup({ final = false, optionResult = () => final ? 2 : 0, firstWeight = () => 3n,
  deadline = () => 7300n, hash = toHex, values = parameter.values } = {}) {
  const client = {
    getBlock: async ({ blockNumber }) => ({ hash: hash(blockNumber) }),
    readContract: vi.fn(async ({ functionName, address, blockNumber }) => {
      if (functionName === 'unfinishedCancellationBlock') return deadline(blockNumber);
      if (functionName === 'result') return optionResult(address, blockNumber);
      if (functionName === 'results') return address === first ? firstWeight(blockNumber) : 2n;
      throw Error(functionName);
    })
  };
  const transact = vi.fn();
  function show(block, account, chainRevision = 1) {
    useGovernance.mockReturnValue({ account, client, transact, currentBlock: block, currentBlockHash: hash(block), chainRevision, addresses: {} });
    useTrackState.mockImplementation(track => ({ state: {
      start: 1n, end: 50n, last: 99n, revealEnd: 99n, token: address, quorum: 2,
      result: block < 100n ? 0 : track === approval ? 2 : track === veto ? 1 : optionResult(track, block)
    } }));
    return <ProposalActions {...props} proposal={{ ...props.proposal, parameter: { ...parameter, values } }} />;
  }
  return { show, transact, readContract: client.readContract };
}

const settle = () => screen.getByRole('button', { name: 'Settle proposal' });

it('distinguishes large amounts in both the tally and the ballot selector', async () => {
  const amounts = [10n ** 18n, 2n * 10n ** 18n];
  const { show } = setup({ values: amounts.map(n => toHex(n, { size: 32 })) });
  await act(async () => { render(show(10n, alice)); });
  amounts.forEach((amount, i) => {
    const name = `Option ${i + 1} · ${amount}`;
    expect(screen.getByRole('option', { name }).value).toBe('option-' + i);
    expect(screen.getByText(name, { selector: 'dt' })).toBeTruthy();
  });
});

it('keeps settlement available without rereading finalized options on later canonical blocks', async () => {
  const earlier = Promise.withResolvers();
  const firstWeight = vi.fn().mockRejectedValue(Error('RPC offline')).mockReturnValueOnce(earlier.promise);
  const { show, readContract } = setup({ final: true, firstWeight });
  const { rerender } = render(show(100n, alice));
  await act(async () => rerender(show(101n, alice)));
  expect(settle().disabled).toBe(true);
  await act(async () => earlier.resolve(3n));
  expect(settle().disabled).toBe(false);
  await act(async () => rerender(show(102n, alice)));
  expect(settle().disabled).toBe(false);
  expect(screen.getByText(/Winning value for option 1/)).toBeTruthy();
  expect(readContract).toHaveBeenCalledTimes(4);
});

it('coalesces queued blocks and refreshes only the unfinished option at the newest block', async () => {
  const earlier = Promise.withResolvers(), later = Promise.withResolvers();
  const firstWeight = vi.fn(block => block === 100n ? earlier.promise : later.promise);
  const { show, readContract } = setup({ firstWeight,
    optionResult: (track, block) => track === second ? 1 : block === 100n ? 0 : 2 });
  const { rerender } = render(show(100n, alice));
  await act(async () => rerender(show(101n, alice)));
  await act(async () => rerender(show(102n, alice)));
  expect(settle().disabled).toBe(true);
  await act(async () => earlier.resolve(1n));
  expect(firstWeight.mock.calls).toEqual([[100n], [102n]]);
  expect(settle().disabled).toBe(true);
  await act(async () => later.resolve(3n));
  expect(settle().disabled).toBe(false);
  expect(screen.getByText(/Winning value for option 1/)).toBeTruthy();
  expect(readContract.mock.calls.filter(([call]) => call.address === second)).toHaveLength(2);
});

it('drops an already displayed winner as soon as the directory detects a reorg', async () => {
  const replacement = Promise.withResolvers();
  let fork = 0n;
  const { show } = setup({ final: true, hash: block => toHex(block + fork), firstWeight: () => fork ? replacement.promise : 3n });
  const { rerender } = render(show(100n, alice));
  await screen.findByText(/Winning value for option 1/);
  fork = 1000n;
  rerender(show(100n, alice, 2));
  expect(settle().disabled).toBe(true);
  expect(screen.queryByText(/Winning value/)).toBeNull();
  await act(async () => replacement.resolve(1n));
  expect(screen.getByText(/Winning value for option 2/)).toBeTruthy();
});

it('discards a delayed winner if its block was replaced before the lookup completed', async () => {
  const earlier = Promise.withResolvers(), later = Promise.withResolvers();
  let fork = 0n;
  const { show } = setup({ final: true, hash: block => toHex(block + fork),
    firstWeight: block => block === 100n ? earlier.promise : later.promise });
  const { rerender } = render(show(100n, alice));
  fork = 1000n;
  await act(async () => rerender(show(101n, alice)));
  await act(async () => earlier.resolve(3n));
  expect(settle().disabled).toBe(true);
  expect(screen.queryByText(/Winning value/)).toBeNull();
  await act(async () => later.resolve(1n));
  expect(screen.getByText(/Winning value for option 2/)).toBeTruthy();
  expect(settle().disabled).toBe(false);
});

it('keeps the known cancellation deadline while refreshing an unfinished option', async () => {
  const earlier = Promise.withResolvers(), later = Promise.withResolvers();
  const { show } = setup({ deadline: block => block === 7300n ? earlier.promise : later.promise });
  const cancel = () => screen.getByRole('button', { name: 'Cancel unfinished proposal' });
  const { rerender } = render(show(7300n, alice));
  await act(async () => earlier.resolve(7300n));
  expect(cancel().disabled).toBe(false);
  await act(async () => rerender(show(7301n, alice)));
  expect(cancel().disabled).toBe(false);
  await act(async () => later.resolve(7300n));
});

it('keeps settlement locked and reports a refusal after switching options', async () => {
  const { show, transact } = setup({ final: true });
  const pending = Promise.withResolvers();
  transact.mockReturnValue(pending.promise);
  await act(async () => { render(show(100n, alice)); });
  const choose = value => fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value } });
  choose('option-0');
  fireEvent.click(settle());
  expect(settle().disabled).toBe(true);
  choose('option-1');
  fireEvent.click(settle());
  expect(transact).toHaveBeenCalledTimes(1);
  expect(transact).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'executeProposal', args: [approval] }));
  await act(async () => pending.reject(Error('Wallet declined settlement')));
  expect(screen.getByRole('alert').textContent).toContain('Wallet declined settlement');
  expect(settle().disabled).toBe(false);
});

it.each(['before', 'after'])('drops a settlement receipt that arrives %s a chain reorganization', async timing => {
  const { show, transact } = setup({ final: true });
  const pending = Promise.withResolvers();
  transact.mockReturnValue(pending.promise);
  const { rerender } = render(show(100n, alice));
  await screen.findByText(/Winning value for option 1/);
  fireEvent.click(settle());
  if (timing === 'before') {
    await act(async () => pending.resolve());
    expect(screen.getByText('Proposal settled.')).toBeTruthy();
  }
  await act(async () => rerender(show(101n, alice, 2)));
  if (timing === 'after') {
    expect(settle().disabled).toBe(true);
    await act(async () => pending.resolve());
  }
  expect(screen.queryByText('Proposal settled.')).toBeNull();
  expect(settle().disabled).toBe(false);
});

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

it('keeps a vote pending on its own option across track switches', async () => {
  const { show, transact } = setup();
  const pending = Promise.withResolvers();
  transact.mockReturnValue(pending.promise);
  await act(async () => { render(show(10n, alice)); });
  const choose = value => fireEvent.change(screen.getByLabelText('Ballot track'), { target: { value } });
  const vote = () => screen.getByRole('button', { name: 'Vote approve' });
  choose('option-0');
  fireEvent.click(vote());
  expect(vote().disabled).toBe(true);
  choose('option-1');
  expect(vote().disabled).toBe(false);
  choose('option-0');
  fireEvent.click(vote());
  expect(transact).toHaveBeenCalledTimes(1);
  choose('approval');
  await act(async () => pending.reject(Error('Wallet declined option 1')));
  expect(screen.queryByRole('alert')).toBeNull();
  choose('option-0');
  expect(screen.getByRole('alert').textContent).toContain('Wallet declined option 1');
  expect(vote().disabled).toBe(false);
});
