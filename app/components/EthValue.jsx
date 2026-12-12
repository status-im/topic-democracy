import React, { useEffect, useState } from 'react'
import { formatUnits, maxUint256, parseUnits } from 'viem'
import './EthValue.css'

const decimals = { ether: 18, finney: 15, szabo: 12, gwei: 9, wei: 0 }

export default function EthValue({
  control = false, disabled = false, value = '0', unit = 'wei', onChange, onError,
}) {
  const [displayUnit, setUnit] = useState(unit)
  const [draft, setDraft] = useState(null)
  const precision = decimals[displayUnit]
  useEffect(() => {
    setUnit(unit)
    setDraft(null)
  }, [unit])
  useEffect(() => {
    setDraft(previous => previous?.wei === value ? previous : null)
  }, [value])

  function edit(text) {
    if (!control || disabled) return
    const normalized = text.replace(',', '.')
    let wei
    try {
      // parseUnits rounds excess decimals. A draft must represent whole wei exactly.
      if (!/^\d+(\.\d*)?$/.test(normalized) || (normalized.split('.')[1]?.length ?? 0) > precision) {
        throw new Error('Enter a nonnegative amount in whole wei')
      }
      const amount = parseUnits(normalized, precision)
      if (amount > maxUint256) throw new Error('Amount exceeds uint256')
      wei = amount.toString()
    } catch (error) {
      setDraft({ text, invalid: true })
      onError?.(error)
      return
    }
    setDraft({ text, wei })
    if (wei !== value) onChange?.(wei, null)
  }

  const amount = formatUnits(BigInt(value), precision)
  return (
    <div className="eth-value">
      {control ? (
        <input aria-label="Amount" type="text" inputMode="decimal"
          value={draft?.text ?? amount} aria-invalid={!!draft?.invalid}
          disabled={disabled} onChange={event => edit(event.target.value)} />
      ) : <p>{amount}</p>}
      <select aria-label="Unit" value={displayUnit} disabled={disabled}
        onChange={event => { setUnit(event.target.value); setDraft(null) }}>
        {Object.keys(decimals).map(name => <option key={name}>{name}</option>)}
      </select>
    </div>
  )
}
