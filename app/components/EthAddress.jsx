import React, { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { isAddress, zeroAddress } from 'viem';
import './EthAddress.css';

function parseAddress(text) {
  if (!/^(0x)?[0-9a-f]{40}$/i.test(text)) return null;
  const address = '0x' + text.slice(-40);
  return isAddress(address) ? address : null;
}

function Hex({ address }) {
  return <code className="hex">
    <strong>{address.slice(0, 6)}</strong>{address.slice(6, -6)}<strong>{address.slice(-6)}</strong>
  </code>;
}

function Identicon({ address, size, scale }) {
  const pixels = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const index = (row * Math.ceil(size / 2) + Math.min(col, size - col - 1)) % 40;
      if (parseInt(address[index + 2], 16) % 2) {
        pixels.push(<rect key={row * size + col} x={col} y={row} width="1" height="1" />);
      }
    }
  }
  return <svg aria-hidden="true" width={size * scale} height={size * scale}
    viewBox={`0 0 ${size} ${size}`} fill={'#' + address.slice(2, 8)}>{pixels}</svg>;
}

export default function EthAddress({
  label = 'Address', value, defaultValue = '', control = true, disabled = false,
  allowZero = true, ens, ENSReverseLookup = true, onLoad, onError, onChange,
  enableToolBar = true, toolBarActions = [], className = 'eth-address',
  colors = true, blocky = true, blockySize = 8, blockyScale = 4,
}) {
  const id = useId();
  const toggle = useRef(null);
  const [local, setLocal] = useState(defaultValue);
  const [result, setResult] = useState({});
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const input = value ?? local;
  const text = input.trim();
  const { address, reverse, error } = result.input === input ? result : {};
  const literal = parseAddress(text);
  const displayed = address || (allowZero || literal !== zeroAddress ? literal : null);
  const publish = useEffectEvent((address, name, error) => {
    onLoad?.(address, name);
    if (error) onError?.(error);
  });

  useEffect(() => {
    let current = true;
    setNotice('');
    setResult({});
    async function resolve() {
      let address = literal;
      let reverse = null;
      try {
        if (!text) return publish(null, null);
        if (!address && text.includes('.')) {
          if (!ens) throw new Error('ENS is unavailable on this network. Enter an address.');
          publish(null, null);
          address = await ens.resolve(text);
          if (!current) return;
          if (!address || address === zeroAddress || !isAddress(address)) throw new Error('ENS name not found.');
        }
        if (!address) throw new Error('Enter a complete Ethereum address.');
        if (!allowZero && address === zeroAddress) throw new Error('Zero address is not allowed.');
        if (ENSReverseLookup && ens?.lookup && address !== zeroAddress) {
          publish(null, null);
          try { reverse = await ens.lookup(address); } catch { /* The address itself is valid. */ }
          if (!current) return;
        }
      } catch (failure) {
        if (!current) return;
        setResult({ input, error: failure.shortMessage || failure.message });
        publish(null, null, failure);
        return;
      }
      setResult({ input, address, reverse });
      publish(address, reverse);
    }
    resolve();
    return () => { current = false; };
  }, [input, text, literal, allowZero, ens, ENSReverseLookup]);

  function change(event) {
    if (value === undefined) setLocal(event.target.value);
    onChange?.(event);
  }

  function close() {
    setOpen(false);
    toggle.current?.focus();
  }

  async function copy(text) {
    close();
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Copied');
    } catch {
      setNotice('Clipboard unavailable. Select the text to copy it.');
    }
  }

  return <span className={className}>
    {control && <label htmlFor={id}>{label}</label>}
    <span className="address-row" style={colors && address ? { borderLeftColor: '#' + address.slice(-6) } : {}}>
      {blocky && address && <Identicon address={address} size={blockySize} scale={blockyScale} />}
      {control ? <input id={id} value={input} disabled={disabled} onChange={change}
        aria-invalid={!!error} aria-describedby={id + '-help'} placeholder={zeroAddress}
        spellCheck={false} autoComplete="off" />
        : displayed && <Hex address={displayed} />}
      {(enableToolBar || toolBarActions.length > 0) && <span className="address-actions"
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
        onKeyDown={event => { if (event.key === 'Escape') close(); }}>
        <button type="button" ref={toggle} aria-label={label + ' actions'} aria-expanded={open}
          onClick={() => setOpen(!open)}>•••</button>
        {open && <span className="address-options">
          {toolBarActions.map(({ text, action }, index) =>
            <button key={index} type="button" disabled={disabled} onClick={action}>{text}</button>)}
          {enableToolBar && address && <button type="button" onClick={() => copy(address)}>Copy address</button>}
          {enableToolBar && reverse && <button type="button" onClick={() => copy(reverse)}>Copy ENS name</button>}
          {enableToolBar && input && input !== address &&
            <button type="button" onClick={() => copy(input)}>Copy input value</button>}
          {enableToolBar && control && !disabled && allowZero && input !== zeroAddress &&
            <button type="button" onClick={() => { close(); change({ target: { value: zeroAddress } }); }}>
              Set to address zero
            </button>}
        </span>}
      </span>}
    </span>
    <small id={id + '-help'} aria-live="polite">
      {error || (text && !address ? 'Resolving…' : reverse)}
      {control && address && address !== input && <Hex address={address} />}
      {notice}
    </small>
  </span>;
}
