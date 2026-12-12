import React from 'react'
import { storiesOf } from '@storybook/react'
import { actions } from '@storybook/addon-actions'
import EthTxSubmit from '../app/components/EthTxSubmit'

const callbacks = actions({
  onSubmission: 'onSubmission', onResult: 'onResult', onReceipt: 'onReceipt', onError: 'onError',
})

function simulate(options) {
  const hash = 'simulated transaction'
  const pending = Promise.resolve({ transactionHash: hash, ...options })
  pending.once = (event, callback) => {
    if (event === 'transactionHash') callback(hash)
    return pending
  }
  return pending
}

const eth = { estimateGas: async () => 21000, sendTransaction: simulate }
const method = { estimateGas: eth.estimateGas, send: simulate }

storiesOf('EthTxSubmit', module)
  .add('Simulated transaction', () =>
    <EthTxSubmit {...callbacks} account="demo" eth={eth} value={{ data: '0x' }} />)
  .add('Simulated contract method', () =>
    <EthTxSubmit {...callbacks} account="demo" eth={eth} value={method} />)
