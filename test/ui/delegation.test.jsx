import { EventEmitter } from 'node:events';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  decodeFunctionData, encodeAbiParameters, toEventSelector, toFunctionSelector, toHex, zeroAddress,
} from 'viem';
import TopicDemocracy from '../../app/TopicDemocracy.jsx';
import { abi } from '../../out/Delegation.sol/Delegation.json';
import { abi as factoryAbi } from '../../out/DelegationFactory.sol/DelegationFactory.json';
import { methodIdentifiers as defaultChain } from '../../out/IDelegation.sol/IDefaultChain.json';
import { methodIdentifiers as delegationLevels } from '../../out/IDelegation.sol/IDelegationLevels.json';

const [alice, bob, dana, parent, child, factory] = '123456'.split('').map(c => '0x' + c.repeat(40));
const hash = '0x' + 'a'.repeat(64);
const interfaceId = methodIdentifiers => toHex(
  Object.values(methodIdentifiers).reduce((id, hex) => id ^ BigInt('0x' + hex), 0n), { size: 4 },
);
const previewId = toFunctionSelector('delegatedToAfterReset(address)');
const word = address => encodeAbiParameters([{ type: 'address' }], [address]);
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const chain = async name => Array.from((await screen.findByRole('list', { name })).querySelectorAll('code'),
  code => code.textContent);

function wallet() {
  const provider = Object.assign(new EventEmitter(), {
    accounts: [alice],
    network: '0x7a69',
    blockNumber: '0xa',
    blockHash: number => toHex(BigInt(number), { size: 32 }),
    estimate: vi.fn(() => '0x10000'),
    send: vi.fn(() => hash),
    read: vi.fn((to, method, who) => who),
    supportsInterface: vi.fn(id => id === '0x01ffc9a7' || id === previewId),
    receipt: vi.fn(() => ({
      status: '0x1', transactionHash: hash, logs: [{
        address: factory, topics: [toEventSelector('InstanceCreated(address)')], data: word(child),
      }],
    })),
  });
  provider.request = vi.fn(async ({ method, params }) => {
    const tx = params?.[0];
    switch (method) {
      case 'eth_accounts': return provider.accounts;
      case 'eth_requestAccounts': return provider.accounts = [alice];
      case 'eth_chainId': return provider.network;
      case 'eth_blockNumber': return provider.blockNumber;
      case 'eth_getBlockByNumber': {
        const number = tx === 'latest' ? provider.blockNumber : tx;
        return { number, hash: provider.blockHash(number) };
      }
      case 'eth_getCode': return tx === factory || provider.ens ? '0x6000' : '0x';
      case 'eth_estimateGas': return provider.estimate(tx);
      case 'eth_sendTransaction': return provider.send(tx);
      case 'eth_getTransactionReceipt': return provider.receipt();
      case 'eth_call': {
        if (provider.ens && tx.to !== child && tx.to !== parent) {
          if (tx.data.startsWith(toFunctionSelector('resolveWithGateways(bytes,bytes,string[])'))) {
            return encodeAbiParameters([{ type: 'bytes' }, { type: 'address' }], [word(await provider.ens), bob]);
          }
          return encodeAbiParameters([{ type: 'string' }, { type: 'address' }, { type: 'address' }], ['', bob, bob]);
        }
        const call = decodeFunctionData({ abi, data: tx.data });
        if (call.functionName === 'supportsInterface') {
          return encodeAbiParameters([{ type: 'bool' }], [provider.supportsInterface(call.args[0])]);
        }
        return word(await provider.read(tx.to, call.functionName, call.args?.[0], params[1]));
      }
      default: throw new Error('Unexpected RPC ' + method);
    }
  });
  vi.stubGlobal('ethereum', provider);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ chainId: 31337, addresses: { DelegationFactory: factory } })));
  return provider;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('builds one transaction with the resolved inputs and opens the emitted instance', async () => {
  const provider = wallet();
  const lookup = Promise.withResolvers();
  const gas = Promise.withResolvers();
  provider.ens = lookup.promise;
  provider.estimate.mockReturnValueOnce(gas.promise);
  render(<TopicDemocracy />);
  const deploy = await screen.findByText('Deploy delegation');
  expect(fetch).toHaveBeenCalledWith('./31337.json', expect.anything());
  change('Parent delegation', '0x123');
  expect(deploy.disabled).toBe(true);
  change('Parent delegation', '  ' + parent + '  ');
  change('Default delegate', 'bob.eth');
  expect(deploy.disabled).toBe(true);
  await act(async () => lookup.resolve(bob));
  await waitFor(() => expect(deploy.disabled).toBe(false));
  fireEvent.click(deploy);
  fireEvent.click(deploy);
  expect(deploy.disabled).toBe(true);
  await waitFor(() => expect(provider.estimate).toHaveBeenCalledTimes(1));
  expect(provider.send).not.toHaveBeenCalled();
  await act(async () => gas.resolve('0x30000'));
  expect(await chain('Delegate chain')).toEqual([alice]);
  expect(window.location.hash).toBe('#/' + child);
  expect(provider.send).toHaveBeenCalledTimes(1);
  const [tx] = provider.send.mock.lastCall;
  expect(tx).toMatchObject({ from: alice, to: factory, gas: '0x30000' });
  expect(decodeFunctionData({ abi: factoryAbi, data: tx.data })).toEqual({
    functionName: 'createDelegation', args: [parent, alice, bob],
  });
});

it('previews inheritance and self-delegation, then refreshes after a confirmed delegate call', async () => {
  const provider = wallet();
  let choice = dana;
  provider.read.mockImplementation((to, method, who) => {
    if (to === child && method === 'delegatedToAfterReset' && who === alice) return bob;
    return who === alice || who === zeroAddress ? choice : who;
  });
  const mined = Promise.withResolvers();
  provider.receipt.mockReturnValueOnce(mined.promise);
  window.history.replaceState(null, '', '#' + child);
  render(<TopicDemocracy />);
  expect(await chain('Delegate chain')).toEqual([alice, dana]);
  provider.read.mockClear();
  change('Delegate', '0x123');
  expect(screen.getByLabelText('Delegate').value).toBe('0x123');
  expect(provider.read).not.toHaveBeenCalled();
  expect(screen.getByText('Set delegate').disabled).toBe(true);
  change('Delegate', zeroAddress);
  expect(await chain('Preview')).toEqual([alice, bob]);
  expect(provider.supportsInterface.mock.calls).toEqual([['0x01ffc9a7'], ['0xffffffff'], [previewId]]);
  expect(provider.read).toHaveBeenCalledWith(child, 'delegatedToAfterReset', alice, '0xa');
  expect(provider.read).not.toHaveBeenCalledWith(parent, 'delegatedTo', alice, expect.anything());
  change('Delegate', alice);
  expect(await chain('Preview')).toEqual([alice]);
  change('Delegate', bob);
  expect(await chain('Preview')).toEqual([alice, bob]);
  fireEvent.click(screen.getByText('Set delegate'));
  await waitFor(() => expect(provider.receipt).toHaveBeenCalled());
  expect(await chain('Delegate chain')).toEqual([alice, dana]);
  const [tx] = provider.send.mock.lastCall;
  expect(tx).toMatchObject({ from: alice, to: child });
  expect(decodeFunctionData({ abi, data: tx.data })).toEqual({ functionName: 'delegate', args: [bob] });
  choice = bob;
  await act(async () => mined.resolve({ status: '0x1', transactionHash: hash, logs: [] }));
  expect(await chain('Delegate chain')).toEqual([alice, bob]);
});

it('keeps a reset preview on one block when the default changes between hops', async () => {
  const provider = wallet();
  window.history.replaceState(null, '', '#/' + child);
  render(<TopicDemocracy />);
  expect(await chain('Delegate chain')).toEqual([alice]);

  provider.blockNumber = '0xb';
  provider.request.mockClear();
  provider.read.mockImplementation((_to, method, who, block) => {
    const at = block === 'latest' ? provider.blockNumber : block;
    if (method === 'delegatedToAfterReset') {
      provider.blockNumber = '0xc';
      return at === '0xb' ? bob : dana;
    }
    return who === bob && at === '0xc' ? dana : who;
  });
  change('Delegate', zeroAddress);
  expect(await chain('Preview')).toEqual([alice, bob]);
  const calls = provider.request.mock.calls.filter(([call]) => call.method === 'eth_call');
  for (const [{ params }] of calls) expect(params[1]).toBe('0xb');
});

it('blocks a reset if a reorganization replaces the preview block between hops', async () => {
  const provider = wallet();
  window.history.replaceState(null, '', '#/' + child);
  render(<TopicDemocracy />);
  expect(await chain('Delegate chain')).toEqual([alice]);

  const original = provider.blockHash(provider.blockNumber);
  provider.read.mockImplementation((_to, method, who) => {
    const replaced = provider.blockHash(provider.blockNumber) !== original;
    if (method === 'delegatedToAfterReset') {
      provider.blockHash = () => '0x' + 'b'.repeat(64);
      return replaced ? dana : bob;
    }
    return replaced && who === bob ? dana : who;
  });
  change('Delegate', zeroAddress);
  expect((await screen.findByRole('alert')).textContent).toMatch(/reorganized/i);
  expect(screen.queryByRole('list', { name: 'Preview' })).toBeNull();
  const submit = screen.getByText('Set delegate');
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(provider.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
  expect(await chain('Preview')).toEqual([alice, dana]);
  await waitFor(() => expect(submit.disabled).toBe(false));
});

it.each([
  ['ERC-165', '0x01ffc9a7'],
  ['IDefaultChain', interfaceId(defaultChain)],
  ['IDelegationLevels', interfaceId(delegationLevels)],
])('allows a reset without guessing the next delegate when only %s is supported', async (_name, id) => {
  const provider = wallet();
  provider.supportsInterface.mockImplementation(probe => probe === '0x01ffc9a7' || probe === id);
  provider.read.mockImplementation((_to, method, who) => method === 'parentDelegation' ? parent : who);
  window.history.replaceState(null, '', '#/' + child);
  render(<TopicDemocracy />);
  expect(await chain('Delegate chain')).toEqual([alice]);
  provider.read.mockClear();
  change('Delegate', zeroAddress);
  await screen.findByText(/does not support a reset preview/i);
  expect(screen.queryByRole('list', { name: 'Preview' })).toBeNull();
  expect(provider.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Set delegate'));
  await waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1));
  const [tx] = provider.send.mock.lastCall;
  expect(decodeFunctionData({ abi, data: tx.data })).toEqual({ functionName: 'delegate', args: [zeroAddress] });
});

it('shows the failure and blocks the reset when the advertised preview fails', async () => {
  const provider = wallet();
  window.history.replaceState(null, '', '#/' + child);
  render(<TopicDemocracy />);
  expect(await chain('Delegate chain')).toEqual([alice]);
  provider.read.mockRejectedValueOnce(new Error('Preview failed'));
  change('Delegate', zeroAddress);
  await screen.findByRole('alert');
  expect(provider.read).toHaveBeenLastCalledWith(child, 'delegatedToAfterReset', alice, '0xa');
  expect(screen.getByText('Set delegate').disabled).toBe(true);
});

it('discards old route reads, shows failures and reloads the selected account', async () => {
  const provider = wallet();
  const stale = Promise.withResolvers();
  provider.read.mockReturnValueOnce(stale.promise);
  window.history.replaceState(null, '', '#/' + parent);
  render(<TopicDemocracy />);
  await waitFor(() => expect(provider.read).toHaveBeenCalledWith(parent, 'delegatedTo', alice, '0xa'));
  window.location.hash = '/' + child;
  expect(await chain('Delegate chain')).toEqual([alice]);
  await act(async () => stale.resolve(bob));
  expect(await chain('Delegate chain')).toEqual([alice]);
  provider.read.mockRejectedValueOnce(new Error('Read failed'));
  provider.accounts = [dana];
  act(() => provider.emit('accountsChanged', provider.accounts));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Retry'));
  expect(await chain('Delegate chain')).toEqual([dana]);
});

it('allows connection and retry, follows account changes and retains manual overrides across networks', async () => {
  const provider = wallet();
  provider.accounts = [];
  const { unmount } = render(<TopicDemocracy />);
  fireEvent.click(await screen.findByText('Connect wallet'));
  expect((await screen.findByLabelText('Controller')).value).toBe(alice);
  window.location.hash = '/' + child;
  expect(await chain('Delegate chain')).toEqual([alice]);
  window.location.hash = '/';
  await screen.findByLabelText('Controller');
  provider.accounts = [bob];
  act(() => provider.emit('accountsChanged', provider.accounts));
  expect((await screen.findByLabelText('Controller')).value).toBe(bob);
  change('Controller', dana);
  provider.network = '0x1';
  act(() => provider.emit('chainChanged', provider.network));
  expect((await screen.findByRole('alert')).textContent).toMatch(/31337/);
  provider.network = '0x7a69';
  fireEvent.click(screen.getByText('Retry'));
  expect((await screen.findByLabelText('Controller')).value).toBe(dana);
  expect(provider.request.mock.calls.filter(([call]) => call.method === 'eth_requestAccounts')).toHaveLength(1);
  unmount();
  expect(provider.listenerCount('accountsChanged')).toBe(0);
  expect(provider.listenerCount('chainChanged')).toBe(0);
});

it('blocks creation without a valid local manifest and during a wallet change', async () => {
  const provider = wallet();
  fetch.mockResolvedValueOnce(new Response('<html>fallback</html>'));
  render(<TopicDemocracy />);
  expect((await screen.findByRole('alert')).textContent).toContain('31337.json');
  fireEvent.click(screen.getByText('Retry'));
  const gas = Promise.withResolvers();
  provider.estimate.mockReturnValueOnce(gas.promise);
  const deploy = await screen.findByText('Deploy delegation');
  await waitFor(() => expect(deploy.disabled).toBe(false));
  fireEvent.click(deploy);
  await waitFor(() => expect(provider.estimate).toHaveBeenCalled());
  provider.accounts = [bob];
  act(() => provider.emit('accountsChanged', provider.accounts));
  await act(async () => gas.resolve('0x30000'));
  expect((await screen.findByLabelText('Controller')).value).toBe(bob);
  expect(provider.send).not.toHaveBeenCalled();
});
