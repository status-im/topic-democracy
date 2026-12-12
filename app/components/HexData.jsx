import React, { useState } from 'react'
import { hexToBytes } from 'viem'
import './HexData.css'

function Byte({ offset, byte, editable, update, onError }) {
  const [draft, setDraft] = useState(null)
  const [active, setActive] = useState(false)
  const text = byte.toString(16).padStart(2, '0')

  function edit(value) {
    setDraft(value)
    if (value.length < 2) return
    if (!/^(?:[\da-f]{2})+$/i.test(value)) {
      onError?.(new Error('Enter complete hexadecimal bytes'))
      return
    }
    if (update(offset, hexToBytes('0x' + value))) setDraft(null)
  }

  return (
    <li className={active ? 'active' : ''}>
      {editable ? (
        <input aria-label={'Byte ' + offset} value={draft ?? text} size={2}
          style={{ width: '100%', font: 'inherit', color: 'inherit', background: 'none', border: 0, padding: 0 }}
          onFocus={event => { event.target.select(); setActive(true) }}
          onBlur={() => { setDraft(null); setActive(false) }}
          onChange={event => edit(event.target.value)}
          onPaste={event => {
            event.preventDefault()
            edit(event.clipboardData.getData('text').trim().replace(/^0x/i, ''))
          }} />
      ) : text}
    </li>
  )
}

export default function HexData({
  buffer, control = false, disabled = false, rowLength = 32, setLength = 4, nohead,
  withSelector = false, onChange, onError,
}) {
  function update(offset, bytes) {
    if (offset + bytes.length > buffer.length) {
      onError?.(new Error('Paste exceeds the end of the buffer'))
      return false
    }
    const next = Uint8Array.from(buffer)
    next.set(bytes, offset)
    onChange?.(next)
    return true
  }

  if (![rowLength, setLength].every(n => Number.isSafeInteger(n) && n > 0)) {
    return <p role="alert">Row and group sizes must be positive integers.</p>
  }

  const rows = []
  const prefix = withSelector ? Math.min(4, buffer.length) : 0
  for (let row = 0; row < buffer.length;) {
    const sets = []
    const isSelector = row < prefix
    const end = isSelector ? prefix : Math.min(buffer.length, row + rowLength)
    for (let start = row; start < end; start += setLength) {
      const items = []
      for (let offset = start; offset < Math.min(end, start + setLength); offset++) {
        items.push(
          <Byte key={offset} offset={offset} byte={buffer[offset]} editable={control && !disabled}
            update={update} onError={onError} />
        )
      }
      sets.push(<ul className="setHex" key={start}>{items}</ul>)
    }
    rows.push(
      <div key={row} className="hex-row">
        {!nohead && <div className="hex-head">[{isSelector ? 'sig' : String(row - prefix).padStart(4, '0')}]:</div>}
        <div className="hex-sets">{sets}</div>
      </div>
    )
    row = end
  }
  return <div className="hexdata"><div className="hex">{rows}</div></div>
}
