import React, { useEffect, useRef, useState } from 'react'
import EthAddress from './EthAddress'
import './EthAddressList.css'

export default function EthAddressList({
  className = 'eth-address-list', values = [], control = false, disabled = false,
  allowAdd = true, allowRemove = true, allowZero = false, onChange, onLoad,
  onError = () => {}, ...addressProps
}) {
  const [newItem, setNewItem] = useState('')
  const [resolved, setResolved] = useState([])
  const last = useRef(null)
  const editable = control && !disabled

  useEffect(() => {
    setResolved(previous => previous.length > values.length ? previous.slice(0, values.length) : previous)
  }, [values.length])

  function resolve(index, value, address) {
    setResolved(previous => {
      const entry = previous[index]
      if (entry?.value === value && entry?.address === address) return previous
      const next = previous.slice()
      next[index] = { value, address }
      return next
    })
  }

  useEffect(() => {
    // Compare source text as well as position so edits cannot reuse a stale lookup.
    const addresses = Array.from(values, (value, index) => {
      const entry = resolved[index]
      return entry && entry.value === value ? entry.address : null
    })
    if (addresses.some(address => !address)) {
      last.current = null
      return
    }
    const key = JSON.stringify([values, addresses])
    if (last.current !== key) {
      last.current = key
      onLoad?.(addresses)
    }
  }, [values, resolved, onLoad])

  const shared = { ...addressProps, allowZero, control, disabled, onError }
  return (
    <ul className={className}>
      {values.map((value, index) => (
        <li className="d-flex" key={index}>
          <EthAddress {...shared} value={value}
            onLoad={address => resolve(index, value, address)}
            onChange={event => {
              const text = event.target.value
              onChange?.(values.map((item, i) => i === index ? text : item))
            }} />
          {editable && allowRemove && (
            <button type="button" onClick={() => onChange?.(values.filter((_, i) => i !== index))}>
              Remove
            </button>
          )}
        </li>
      ))}
      {editable && allowAdd && (
        <li className="d-flex new-item">
          <EthAddress {...shared} enableToolBar={false} ENSReverseLookup={false}
            value={newItem} onChange={event => setNewItem(event.target.value)}
            onLoad={address => {
              if (!address || !newItem) return
              onChange?.([...values, newItem])
              setNewItem('')
            }} />
        </li>
      )}
    </ul>
  )
}
