import React, { useState } from 'react';
import DelegationModel from '../models/DelegationModel.js';
import EthAddress from './EthAddress.jsx';
import TransactionSendButton from './TransactionSendButton.jsx';

const fields = [
  ['controller', 'Controller'],
  ['defaultDelegate', 'Default delegate'],
  ['parent', 'Parent delegation'],
];

export default function DelegationFactoryUI({ connection, draft, setDraft }) {
  const { account, ens } = connection;
  const [resolved, setResolved] = useState({});
  const [pending, setPending] = useState(false);

  return <>
    <h1>Create delegation</h1>
    <p>Use the zero address for no controller, default delegate or parent.</p>
    {fields.map(([name, label]) =>
      <EthAddress key={name} label={label} value={draft[name] ?? account}
        ens={ens} allowZero disabled={pending}
        onChange={event => {
          setResolved(values => ({ ...values, [name]: null }));
          setDraft({ ...draft, [name]: event.target.value });
        }}
        onLoad={address => setResolved(values => ({ ...values, [name]: address }))}
      />
    )}
    <TransactionSendButton account={account} text="Deploy delegation"
      disabled={fields.some(([name]) => !resolved[name])}
      onPending={setPending}
      sendTransaction={({ account, onSend }) => DelegationModel.deploy(
        resolved.parent, resolved.controller, resolved.defaultDelegate, account, connection, onSend,
      )}
      onResult={model => { window.location.hash = '/' + model.address; }}
    />
  </>;
}
