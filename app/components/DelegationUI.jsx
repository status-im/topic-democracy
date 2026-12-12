import React, { useEffect, useMemo, useState } from 'react';
import DelegationModel from '../models/DelegationModel.js';
import EthAddress from './EthAddress.jsx';
import TransactionSendButton from './TransactionSendButton.jsx';

function useChain(model, account, firstHop) {
  const [result, setResult] = useState({});
  useEffect(() => {
    if (firstHop === null) return;
    let current = true;
    model.delegationOf(account, firstHop).then(
      chain => { if (current) setResult({ model, firstHop, chain }); },
      error => { if (current) setResult({ model, firstHop, error: error.shortMessage || error.message }); },
    );
    return () => { current = false; };
  }, [model, account, firstHop]);
  return result.model === model && result.firstHop === firstHop ? result : {};
}

function Chain({ title, result, ens }) {
  return <>
    <h2>{title}</h2>
    {result.error ? <p role="alert">{result.error}</p>
      : result.chain === null ? <p role="status">
        This contract does not support a reset preview. You can still reset your delegation.
      </p>
      : result.chain === undefined ? <p role="status">Loading chain…</p>
      : <ol aria-label={title}>
        {result.chain.map(address => <li key={address}>
          <EthAddress value={address} label={address} control={false} ens={ens} />
        </li>)}
      </ol>}
  </>;
}

export default function DelegationUI({ address, connection }) {
  const { account, ens } = connection;
  const [revision, setRevision] = useState(0);
  const model = useMemo(() => new DelegationModel(address, connection), [address, connection, revision]);
  const [text, setText] = useState('');
  const [target, setTarget] = useState(null);
  const [pending, setPending] = useState(false);
  const current = useChain(model, account);
  const preview = useChain(model, account, target);

  return <>
    <h1>Delegation</h1>
    <EthAddress value={address} control={false} label="Delegation contract" ens={ens} />
    <Chain title="Delegate chain" result={current} ens={ens} />
    {current.error && <button type="button" onClick={() => setRevision(revision + 1)}>Retry</button>}
    <h2>Change delegate</h2>
    <p>Use your own address to end the chain, or zero to clear your choice. Changes apply to every topic that uses this delegation contract.</p>
    <EthAddress label="Delegate" value={text} disabled={pending} allowZero ens={ens}
      onChange={event => { setTarget(null); setText(event.target.value); }}
      onLoad={setTarget}
    />
    {target && <Chain title="Preview" result={preview} ens={ens} />}
    {preview.error && !current.error && <button type="button" onClick={() => setRevision(revision + 1)}>Retry preview</button>}
    <TransactionSendButton account={account} text="Set delegate"
      disabled={!current.chain || !target || preview.chain === undefined}
      onPending={setPending}
      sendTransaction={({ account, onSend }) => model.delegate(account, target, onSend)}
      onResult={() => {
        setText('');
        setTarget(null);
        setRevision(revision + 1);
      }}
    />
  </>;
}
