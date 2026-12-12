import React, { useEffect, useRef, useState } from 'react';

export default function TransactionSendButton({
  account, sendTransaction, text = 'Send transaction', disabled, className, icon,
  onSend, onReceipt, onResult, onError, onPending,
}) {
  const locked = useRef(false);
  const mounted = useRef(false);
  const [pending, setPending] = useState(false);
  const [hash, setHash] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function submit() {
    if (!account || disabled || locked.current) return;
    locked.current = true;
    setPending(true);
    setError('');
    setHash('');
    try {
      onPending?.(true);
      const result = await sendTransaction({
        account,
        onSend(value) {
          if (!mounted.current) return;
          setHash(value);
          onSend?.(value);
        },
      });
      if (mounted.current) {
        onReceipt?.(result?.receipt ?? result);
        onResult?.(result);
      }
    } catch (failure) {
      if (mounted.current) {
        setError(failure.shortMessage || failure.message || String(failure));
        onError?.(failure);
      }
    } finally {
      locked.current = false;
      if (mounted.current) {
        setPending(false);
        onPending?.(false);
      }
    }
  }

  return <>
    <button type="button" className={className} disabled={disabled || pending || !account} onClick={submit}>
      {icon}{pending ? 'Waiting for confirmation…' : text}
    </button>
    {hash && <p role="status">Transaction <code>{hash}</code></p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
