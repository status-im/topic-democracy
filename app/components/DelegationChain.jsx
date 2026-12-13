import React from 'react'
import EthAddress from './EthAddress'

export default function DelegationChain({ delegation }) {
  return (
    <ol aria-label="Delegation chain">
      {delegation.map(address => (
        <li key={address.toLowerCase()}>
          <EthAddress value={address} blockyScale={3} control={false} />
        </li>
      ))}
    </ol>
  )
}
