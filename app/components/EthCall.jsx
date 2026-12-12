import React, { useEffect, useState } from 'react'
import { zeroAddress } from 'viem'
import EthAddress from './EthAddress'
import EthValue from './EthValue'
import EthData from './EthData'
import './EthCall.css'

export default function EthCall({
  control = false, disabled = false, abi, onError, onChange, ens,
  value = { value: '0', data: '0x', to: zeroAddress },
}) {
  const [destination, setDestination] = useState(null)
  useEffect(() => setDestination(null), [value.to])

  function update(field, next) {
    if (control && !disabled && next != null && value[field] !== next) {
      onChange?.({ ...value, [field]: next })
    }
  }

  const shared = { control, disabled, onError }
  return (
    <div className="eth-call">
      <ul>
        <li>
          <small className="text-secondary">Destination:</small>
          <EthAddress {...shared} ens={ens} blockyScale={4}
            value={destination ?? value.to}
            onChange={event => setDestination(event.target.value)}
            onLoad={address => update('to', address)} />
        </li>
        <li>
          <small className="text-secondary">Value:</small>
          <EthValue {...shared} value={value.value} onChange={amount => update('value', amount)} />
        </li>
        <li>
          <small className="text-secondary">Data:</small>
          <EthData {...shared} ens={ens} abi={abi} value={value.data}
            onChange={data => update('data', data)} />
        </li>
      </ul>
    </div>
  )
}
