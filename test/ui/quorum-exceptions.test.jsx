import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { encodeFunctionData, getAddress, toHex, zeroAddress, zeroHash } from 'viem';
import { governance } from '../../app/actions-ui/contracts.ts';
import { checkClaimWindow } from '../../app/actions-ui/proofSnapshot.ts';
import { ProposedExceptions, readQuorumExceptions } from '../../app/actions-ui/QuorumExceptions.tsx';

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
