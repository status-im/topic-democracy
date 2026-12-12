import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { encodeFunctionData, getAddress, toHex, zeroAddress, zeroHash } from 'viem';
import { governance } from '../../app/actions-ui/contracts.ts';
import { checkClaimWindow, exceptionWindowWarnings } from '../../app/actions-ui/proofSnapshot.ts';
import { ProposedExceptions, readQuorumExceptions } from '../../app/actions-ui/QuorumExceptions.tsx';
import { ProposalForm } from '../../app/actions-ui/ProposalForm.tsx';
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

it('warns about short optimistic posting windows on the affected democracy before submitting a list change', async () => {
  const root = { id: zeroHash, title: 'Root', democracy, stake: 0n, quorum: 2, proposalFactory: reserve,
    startDelay: 3n, votingDelay: 7n, tabulationDelay: 4n };
  const topics = [root, { ...root, id: '0x01', title: 'Finance' }, { ...root, id: '0x02', title: 'Long', tabulationDelay: 5n },
    { ...root, democracy: reserve, title: 'Unrelated' }];
  const values = { token: reserve, bondAsset: reserve, isTopicAllowed: true, blockHashes: zeroHash, storageRoots: zeroHash,
    base: reserve, enrollmentRequired: false, reviewBlocks: 3600n, responseBlocks: 3600n, collateral: zeroAddress };
  const readContract = vi.fn(async ({ functionName }) => values[functionName]);
  const client = { readContract, getBlockNumber: async () => 20n, call: async () => ({}) };
  useGovernance.mockReturnValue({ addresses: {}, client, topics, account: reserve });
  render(<ProposalForm democracy={{ address: democracy }} topic={root} />);
  const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('Proposal name', 'Update reserves');
  change('Action', 'exceptions');
  const review = async value => {
    change('Excluded accounts', value);
    fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
    expect((await screen.findByRole('button', { name: 'Submit proposal' })).disabled).toBe(false);
  };
  await review(reserve);
  const warning = screen.getByRole('alert').textContent;
  expect(warning).toMatch(/optimistic/i);
  expect(warning).toMatch(/Root.*5 blocks/);
  expect(warning).toMatch(/Finance.*5 blocks/);
  expect(warning).not.toMatch(/Long|Unrelated/);
  await review('');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(readContract.mock.calls.filter(([call]) => call.functionName === 'base')).toHaveLength(1);

  change('Action', 'advanced');
  change('Destination contract', democracy);
  change('Calldata', encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [[reserve, reserve]] }));
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  await screen.findByRole('button', { name: 'Submit proposal' });
  expect(screen.getByRole('alert').textContent).toBe(warning);
});

it('skips enrolled ballots and distinguishes an unavailable factory from a short window', async () => {
  const topics = [{ proposalFactory: reserve, tabulationDelay: 4n }];
  const values = { token: reserve, blockHashes: zeroHash, storageRoots: zeroHash, base: reserve,
    enrollmentRequired: true, reviewBlocks: 3600n, responseBlocks: 3600n, collateral: zeroAddress };
  const client = { readContract: async ({ functionName }) => values[functionName] };
  expect(await exceptionWindowWarnings(client, democracy, topics, 1, 20n)).toEqual([]);
  client.readContract = async ({ functionName }) => {
    if (functionName === 'base') throw Error('RPC unavailable');
    return values[functionName];
  };
  await expect(exceptionWindowWarnings(client, democracy, topics, 1, 20n)).rejects.toThrow('RPC unavailable');
});
