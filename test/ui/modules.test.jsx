import React, { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { decodeFunctionData, encodeFunctionData, maxUint256, parseAbi } from 'viem'
import DelegationChain from '../../app/components/DelegationChain.jsx'
import EthAddressList from '../../app/components/EthAddressList.jsx'
import EthCall from '../../app/components/EthCall.jsx'
import EthData from '../../app/components/EthData.jsx'
import EthTxSubmit from '../../app/components/EthTxSubmit.jsx'
import EthValue from '../../app/components/EthValue.jsx'
import HexData from '../../app/components/HexData.jsx'

const [alice, bob] = ['1', '2'].map(digit => '0x' + digit.repeat(40))
const abi = parseAbi(['function set(uint256 count, bytes payload)'])
const data = encodeFunctionData({ abi, args: [7n, '0xab'] })
const click = name => fireEvent.click(screen.getByRole('button', { name }))
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

function Controlled({ component: Component, initial, onChange, ...props }) {
  const [value, setValue] = useState(initial)
  return <Component {...props} control value={value} onChange={next => { setValue(next); onChange(next) }} />
}

describe('calldata and amount editing', () => {
  it('preserves empty, short and unknown selectors without decoding them', () => {
    const onError = vi.fn()
    const onChange = vi.fn()
    const { rerender } = render(<EthData onError={onError} onChange={onChange} />)
    click('Hex editor')
    expect(screen.getByLabelText('Calldata').value).toBe('0x')
    for (const value of ['0xab', '0xdeadbeef01']) {
      rerender(<EthData abi={abi} value={value} onError={onError} onChange={onChange} />)
      expect(screen.getByLabelText('Calldata').value).toBe(value)
    }
    expect(onError).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('retains malformed calldata and never substitutes a selector for missing arguments', () => {
    const onChange = vi.fn()
    const onError = vi.fn()
    const truncated = data.slice(0, 10)
    render(<EthData control value={truncated} abi={abi} onChange={onChange} onError={onError} />)
    expect(onError).toHaveBeenCalledTimes(1)
    click('Hex editor')
    expect(screen.getByLabelText('Calldata').value).toBe(truncated)
    click('ABI form')
    type('Method', truncated)
    expect(onChange).not.toHaveBeenCalled()
    type('count', '1')
    expect(onChange.mock.lastCall[0]).toBe(encodeFunctionData({ abi, args: [1n, '0x'] }))
  })

  it('keeps an invalid argument as a draft until the entire call encodes', () => {
    const onError = vi.fn()
    const onChange = vi.fn()
    render(<Controlled component={EthData} initial={data} abi={abi} onError={onError} onChange={onChange} />)
    type('count', '-1')
    type('payload', '0xf')
    type('count', '12')
    expect(screen.getByLabelText('payload').value).toBe('0xf')
    expect(onError).toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    type('payload', '0xff')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(encodeFunctionData({ abi, args: [12n, '0xff'] }))
  })

  it('rejects invalid amounts and excess precision without replacing the previous wei amount', () => {
    const onError = vi.fn()
    const onChange = vi.fn()
    render(<Controlled component={EthValue} initial="123" onError={onError} onChange={onChange} />)
    for (const value of ['oops', '', '-1', '1.1', String(maxUint256 + 1n)]) type('Amount', value)
    expect(onChange).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(5)
    type('Unit', 'ether')
    expect(screen.getByLabelText('Amount').value).toBe('0.000000000000000123')
    type('Amount', '1.25')
    expect(onChange).toHaveBeenCalledWith('1250000000000000000')
  })

  it('accepts a new ABI only when valid and propagates byte edits as complete calldata', () => {
    const onAbiChange = vi.fn()
    const onChange = vi.fn()
    render(<Controlled component={EthData} initial={data} onAbiChange={onAbiChange} onChange={onChange} />)
    click('Options')
    type('Set ABI', '[')
    expect(onAbiChange).not.toHaveBeenCalled()
    type('Set ABI', JSON.stringify(abi))
    expect(onAbiChange).toHaveBeenCalledWith(abi)
    click('ABI form')
    expect(screen.getByLabelText('count').value).toBe('7')
    click('Hex editor')
    type('Calldata', '0xff0')
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Byte 3').closest('.hex-row').textContent).toBe('[sig]:')
    expect(screen.getByLabelText('Byte 35').closest('.hex-row').textContent).toBe('[0000]:')
    type('Byte 35', '09')
    expect(onChange).toHaveBeenCalledWith(encodeFunctionData({ abi, args: [9n, '0xab'] }))
    click('ABI form')
    expect(screen.getByLabelText('count').value).toBe('9')
  })

  it('edits across row and set boundaries without mutating the source or allowing overflow', () => {
    const buffer = Uint8Array.from([0, 1, 2, 3, 4, 5])
    const onChange = vi.fn()
    const onError = vi.fn()
    render(<HexData control buffer={buffer} rowLength={3} setLength={2} onChange={onChange} onError={onError} />)
    const paste = (offset, value) => fireEvent.paste(screen.getByLabelText('Byte ' + offset), {
      clipboardData: { getData: () => value },
    })
    paste(2, '0xffab')
    expect([...onChange.mock.lastCall[0]]).toEqual([0, 1, 255, 171, 4, 5])
    expect([...buffer]).toEqual([0, 1, 2, 3, 4, 5])
    paste(5, 'aabb')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it.each([{ control: false }, { control: true, disabled: true }])('honors %o in every editor', props => {
    render(<EthData {...props} value={data} abi={abi} />)
    expect(screen.getByLabelText('Method').disabled).toBe(true)
    expect(screen.getByLabelText('count').disabled).toBe(true)
    click('Hex editor')
    expect(screen.getByLabelText('Calldata').disabled).toBe(true)
    expect(screen.queryByLabelText('Byte 0')).toBeNull()
    click('Options')
    expect(screen.getByLabelText('Set ABI').disabled).toBe(true)
  })
})

describe('address resolution', () => {
  it('stores text while editing a destination and emits only the resolved address', async () => {
    const pending = Promise.withResolvers()
    const ens = { resolve: () => pending.promise }
    const onChange = vi.fn()
    const tx = { to: alice, value: '0', data: '0x' }
    render(<Controlled component={EthCall} initial={tx} ens={ens} onChange={onChange} />)
    type('Address', 'bob.eth')
    expect(screen.getByLabelText('Address').value).toBe('bob.eth')
    expect(onChange).not.toHaveBeenCalled()
    await act(async () => pending.resolve(bob))
    expect(onChange).toHaveBeenCalledWith({ ...tx, to: bob })
    expect(screen.getByLabelText('Address').value).toBe(bob)
    type('Address', alice)
    expect(onChange.mock.lastCall[0].to).toBe(alice)
  })

  it('waits for out-of-order lookups and never emits sparse or stale addresses', async () => {
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const ens = { resolve: name => name === 'one.eth' ? first.promise : second.promise }
    const onLoad = vi.fn()
    const { rerender } = render(<EthAddressList ens={ens} values={['one.eth', 'two.eth']} onLoad={onLoad} />)
    await act(async () => second.resolve(bob))
    expect(onLoad).not.toHaveBeenCalled()
    await act(async () => first.resolve(alice))
    expect(onLoad).toHaveBeenCalledWith([alice, bob])
    rerender(<EthAddressList ens={ens} values={['invalid', 'two.eth']} onLoad={onLoad} />)
    expect(onLoad).toHaveBeenCalledTimes(1)
    rerender(<EthAddressList ens={ens} values={[bob]} onLoad={onLoad} />)
    expect(onLoad.mock.lastCall[0]).toEqual([bob])
  })

  it('encodes an address array only after resolution', async () => {
    const abi = parseAbi(['function add(address[] owners)'])
    const initial = encodeFunctionData({ abi, args: [[alice]] })
    const onChange = vi.fn()
    render(<Controlled component={EthData} initial={initial} abi={abi} onChange={onChange} />)
    fireEvent.change(screen.getAllByLabelText('Address')[0], { target: { value: 'bad' } })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(screen.getAllByLabelText('Address')[0], { target: { value: bob } })
    expect(decodeFunctionData({ abi, data: onChange.mock.lastCall[0] }).args).toEqual([[bob]])
  })

  it('renders one list item per delegation hop', () => {
    render(<DelegationChain delegation={[alice, bob]} />)
    expect(screen.getAllByRole('listitem').map(item => item.querySelector('code').textContent)).toEqual([alice, bob])
  })
})

describe('EthTxSubmit', () => {
  it.each(['method', 'transaction'])('locks before gas estimation and uses the same sender for a %s', async kind => {
    const gas = Promise.withResolvers()
    const estimateGas = vi.fn(() => gas.promise)
    const receipt = { status: true }
    const send = vi.fn(() => Object.assign(Promise.resolve(receipt), {
      once: (event, callback) => { if (event === 'transactionHash') callback('example hash') },
    }))
    const onSubmission = vi.fn()
    const onReceipt = vi.fn()
    const onResult = vi.fn()
    const method = kind === 'method'
    const value = method ? { estimateGas, send } : { from: bob, to: alice }
    render(<EthTxSubmit account={alice} value={value} eth={{ estimateGas, sendTransaction: send }}
      onSubmission={onSubmission} onReceipt={onReceipt} onResult={onResult} />)
    const button = screen.getByRole('button')
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    expect(estimateGas).toHaveBeenCalledTimes(1)
    const request = method ? { from: alice } : { from: alice, to: alice }
    expect(estimateGas).toHaveBeenCalledWith(request)
    await act(async () => gas.resolve(123))
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ ...request, gas: 123 })
    expect(onSubmission).toHaveBeenCalledWith('example hash')
    expect(onReceipt).toHaveBeenCalledWith(receipt)
    expect(onResult).toHaveBeenCalledWith(receipt)
    expect(button.disabled).toBe(false)
  })

  it('unlocks after a synchronous provider failure', async () => {
    const eth = { estimateGas: () => { throw new Error('estimation failed') } }
    render(<EthTxSubmit account={alice} value={{}} eth={eth} />)
    const button = screen.getByRole('button')
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(screen.getByRole('alert').textContent).toBe('estimation failed')
  })
})
