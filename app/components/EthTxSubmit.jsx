import React from 'react'
import TransactionSendButton from './TransactionSendButton'

// Support Web3 contract methods and plain transactions with the same submission lock.
export default function EthTxSubmit({
  value, account, eth = globalThis.web3?.eth, onSubmission, ...props
}) {
  async function submit({ account: from, onSend }) {
    const method = typeof value.estimateGas === 'function' && typeof value.send === 'function'
    const request = method ? { from } : { ...value, from }
    const gas = method ? await value.estimateGas(request) : await eth.estimateGas(request)
    const options = { ...request, gas }
    const pending = method ? value.send(options) : eth.sendTransaction(options)
    pending.once('transactionHash', onSend)
    return pending
  }

  return (
    <TransactionSendButton {...props} account={account || value.from}
      sendTransaction={submit} onSend={onSubmission} />
  )
}
