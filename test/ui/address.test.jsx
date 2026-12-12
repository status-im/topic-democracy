import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { zeroAddress } from 'viem';
import EthAddress from '../../app/components/EthAddress.jsx';
import TransactionSendButton from '../../app/components/TransactionSendButton.jsx';

const alice = '0x1234567890123456789012345678901234567890';
const bob = '0x' + '2'.repeat(40);

it('renders exactly 42 characters and supports editing and copying from the keyboard', async () => {
  const user = userEvent.setup();
  const { container, rerender } = render(<EthAddress control={false} value={alice.slice(2)} />);
  expect(container.querySelector('.hex').textContent).toBe(alice);
  rerender(<EthAddress key="editable" defaultValue={alice} />);
  await user.tab();
  const input = screen.getByRole('textbox');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(alice);
  await user.keyboard('{Control>}a{/Control}' + bob);
  await user.tab();
  await user.keyboard('{Enter}');
  await user.tab();
  expect(document.activeElement.textContent).toBe('Copy address');
  await user.keyboard('{Enter}');
  expect(await navigator.clipboard.readText()).toBe(bob);
  expect(document.activeElement.getAttribute('aria-expanded')).toBe('false');
});

it('ignores obsolete forward and reverse ENS responses and stops publishing after unmount', async () => {
  const forward = Promise.withResolvers();
  const reverse = Promise.withResolvers();
  const unmounted = Promise.withResolvers();
  const ens = {
    resolve: vi.fn().mockReturnValueOnce(forward.promise).mockReturnValueOnce(unmounted.promise),
    lookup: vi.fn(address => address === alice ? reverse.promise : Promise.resolve('bob.eth')),
  };
  const onLoad = vi.fn();
  const { unmount } = render(<EthAddress ens={ens} onLoad={onLoad} defaultValue="old.eth" />);
  const change = value => fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  change(alice);
  change(bob);
  await screen.findByText('bob.eth');
  await act(async () => { forward.resolve(alice); reverse.resolve('alice.eth'); });
  expect(onLoad.mock.lastCall).toEqual([bob, 'bob.eth']);
  expect(ens.lookup).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('alice.eth')).toBeNull();
  change('pending.eth');
  unmount();
  onLoad.mockClear();
  await act(async () => unmounted.resolve(alice));
  expect(onLoad).not.toHaveBeenCalled();
});

it('rejects bare zero when zero is not allowed', () => {
  const onLoad = vi.fn();
  render(<EthAddress allowZero={false} value={zeroAddress.slice(2)} onLoad={onLoad} />);
  expect(onLoad.mock.lastCall[0]).toBeNull();
  expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBe('true');
});

it('unlocks after synchronous and asynchronous failures and blocks re-entry before render', async () => {
  const send = vi.fn()
    .mockImplementationOnce(() => { throw new Error('Rejected'); })
    .mockRejectedValueOnce(new Error('Reverted'))
    .mockImplementationOnce(async () => { button.click(); return {}; });
  render(<TransactionSendButton account={alice} sendTransaction={send} />);
  const button = screen.getByRole('button');
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toBe('Rejected');
  fireEvent.click(button);
  await screen.findByText('Reverted');
  await act(async () => button.click());
  expect(send).toHaveBeenCalledTimes(3);
  expect(button.disabled).toBe(false);
});
