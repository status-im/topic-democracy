import React, { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { bytesToHex, decodeFunctionData, encodeFunctionData, hexToBytes, toFunctionSelector } from 'viem'
import EthAddress from './EthAddress'
import EthAddressList from './EthAddressList'
import HexData from './HexData'
import './EthData.css'

const isBytes = value => /^0x(?:[\da-fA-F]{2})*$/.test(value)

function methodsOf(abi) {
  if (!Array.isArray(abi)) throw new Error('Expected a JSON ABI array')
  return abi.filter(item => item.type === 'function' && !item.constant &&
    !['view', 'pure'].includes(item.stateMutability)).map(method => {
    if (!method.name || !Array.isArray(method.inputs) || method.inputs.some(input => !input.type)) {
      throw new Error('Invalid ABI function')
    }
    return { ...method, selector: toFunctionSelector(method) }
  })
}

function decode(value, abi) {
  const methods = methodsOf(abi)
  const method = methods.find(item => item.selector === value.slice(0, 10).toLowerCase())
  // The raw bytes are useful even without an ABI or a matching selector.
  if (!method) return { methods }
  try {
    const { args = [] } = decodeFunctionData({ abi: [method], data: value })
    return { methods, method, args }
  } catch (error) {
    return { methods, error }
  }
}

function argument(type, value) {
  if (/^u?int\d*$/.test(type)) {
    if (!/^-?\d+$/.test(value)) throw new Error('Enter an integer')
    return BigInt(value)
  }
  if (/^bytes\d*$/.test(type) && !isBytes(value)) throw new Error('Enter complete hexadecimal bytes')
  return value
}

function AbiForm({ decoded, value, editable, control, ens, onChange, onError }) {
  const [draft, setDraft] = useState(null)
  const submitted = useRef(null)
  const form = draft ?? decoded
  const { method, args } = form

  useEffect(() => setDraft(null), [decoded])
  useEffect(() => {
    if (!editable || !draft || draft === submitted.current || draft.source !== decoded) return
    if (draft.args.some(arg => arg == null)) return
    submitted.current = draft
    let encoded, params
    try {
      params = draft.args.map((arg, i) => argument(draft.method.inputs[i].type, arg))
      encoded = encodeFunctionData({ abi: [draft.method], args: params })
    } catch (error) {
      onError?.(error)
      return
    }
    if (encoded !== value) onChange?.(encoded, { method: draft.method, params })
  }, [draft, decoded, value, editable, onChange, onError])

  function choose(selector) {
    const method = decoded.methods.find(item => item.selector === selector)
    const args = method.inputs.map(({ type }) => {
      if (type === 'address[]') return []
      if (type === 'string') return ''
      if (type === 'bytes') return '0x'
      if (type === 'bool') return false
      return null
    })
    setDraft({ method, args, source: decoded })
  }

  function edit(index, next, text = next) {
    setDraft(previous => {
      const current = previous ?? decoded
      const args = current.args.slice()
      args[index] = next
      return { ...current, source: decoded, args, text: { ...current.text, [index]: text } }
    })
  }

  function field({ type, name }, index) {
    const text = form.text?.[index] ?? args[index]
    const common = { 'aria-label': name || type, disabled: !editable }
    if (type === 'address' || type === 'address[]') {
      const addressProps = {
        control, disabled: !editable, ens, onError, allowZero: true,
        onLoad: resolved => {
          if (resolved && args[index] == null && form.text?.[index] != null) edit(index, resolved, text)
        },
      }
      return type === 'address[]'
        ? <EthAddressList {...addressProps} values={text ?? []} onChange={list => edit(index, null, list)} />
        : <EthAddress {...addressProps} value={text ?? ''} onChange={event => edit(index, null, event.target.value)} />
    }
    if (type === 'bool') {
      return <input {...common} type="checkbox" checked={text} onChange={event => edit(index, event.target.checked)} />
    }
    const props = { ...common, value: String(text ?? ''), onChange: event => edit(index, event.target.value) }
    return type === 'bytes' ? <textarea {...props} /> : <input {...props} />
  }

  return (
    <>
      <select disabled={!editable} aria-label="Method" value={method?.selector ?? ''}
        onChange={event => choose(event.target.value)}>
        <option value="" disabled>Select method</option>
        {decoded.methods.map(item => <option key={item.selector} value={item.selector}>{item.name}</option>)}
      </select>
      <ul>
        {method?.inputs.map((input, index) => (
          <li key={method.selector + index}>
            <small>{input.name} ({input.type})</small> {field(input, index)}
          </li>
        ))}
      </ul>
    </>
  )
}

export default function EthData({
  value = '0x', abi = [], control = false, disabled = false, ens, onChange, onError, onAbiChange,
}) {
  const [tab, setTab] = useState('ABI form')
  const abiSource = JSON.stringify(abi)
  const [abiText, setAbiText] = useState(abiSource)
  const [activeAbi, setActiveAbi] = useState(abiSource)
  const [raw, setRaw] = useState(value)
  const editable = control && !disabled

  useEffect(() => {
    setAbiText(abiSource)
    setActiveAbi(abiSource)
  }, [abiSource])
  useEffect(() => setRaw(value), [value])
  const decoded = useMemo(() => {
    try {
      return decode(value, JSON.parse(activeAbi))
    } catch (error) {
      return { methods: [], error }
    }
  }, [value, activeAbi])
  const reportError = useEffectEvent(error => onError?.(error))
  useEffect(() => { if (decoded.error) reportError(decoded.error) }, [decoded])

  function updateAbi(text) {
    if (!editable) return
    setAbiText(text)
    let parsed
    try {
      parsed = JSON.parse(text)
      methodsOf(parsed)
    } catch (error) {
      onError?.(error)
      return
    }
    setActiveAbi(text)
    onAbiChange?.(parsed)
  }

  function updateBytes(text) {
    if (!editable) return
    setRaw(text)
    if (!isBytes(text)) {
      onError?.(new Error('Enter complete hexadecimal bytes prefixed with 0x'))
      return
    }
    if (text !== value) onChange?.(text)
  }

  return (
    <div className="eth-calldata">
      {['ABI form', 'Hex editor', 'Options'].map(name => (
        <button key={name} type="button" aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>
      ))}
      <div hidden={tab !== 'ABI form'}>
        <AbiForm {...{ decoded, value, editable, control, ens, onChange, onError }} />
      </div>
      {tab === 'Hex editor' && (
        <div>
          <textarea aria-label="Calldata" value={raw} disabled={!editable}
            onChange={event => updateBytes(event.target.value)} />
          {isBytes(value) && (
            <HexData withSelector control={control} disabled={disabled} buffer={hexToBytes(value)}
              onChange={bytes => updateBytes(bytesToHex(bytes))} onError={onError} />
          )}
        </div>
      )}
      {tab === 'Options' && (
        <label>Set ABI
          <textarea value={abiText} disabled={!editable} placeholder="[]"
            onChange={event => updateAbi(event.target.value)} />
        </label>
      )}
    </div>
  )
}
