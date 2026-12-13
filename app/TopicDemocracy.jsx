import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { isAddress, zeroAddress } from 'viem';
import { connect } from './wallet.js';
import DelegationUI from './components/DelegationUI.jsx';
import DelegationFactoryUI from './components/DelegationFactoryUI.jsx';
import './TopicDemocracy.css';

function subscribe(listener) {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

function route() {
  return window.location.hash.replace(/^#\/?/, '');
}

function useWallet(address) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({});
  useEffect(() => {
    const provider = window.ethereum;
    let controller;
    async function refresh(requestAccess = false) {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      setState({});
      try {
        const connection = await connect(provider, requestAccess, signal);
        if (!signal.aborted) setState({ address, connection, requestAccess: () => refresh(true) });
      } catch (error) {
        if (!signal.aborted) setState({ address, error: error.shortMessage || error.message || String(error) });
      }
    }
    const changed = () => refresh();
    const events = ['accountsChanged', 'chainChanged', 'connect', 'disconnect'];
    for (const event of events) provider?.on?.(event, changed);
    refresh();
    return () => {
      controller.abort();
      for (const event of events) provider?.removeListener?.(event, changed);
    };
  }, [attempt, address]);

  if (state.address !== address) return {};
  return { ...state, retry: () => setAttempt(attempt + 1) };
}

export default function TopicDemocracy() {
  const address = useSyncExternalStore(subscribe, route);
  const { connection, error, retry, requestAccess } = useWallet(address);
  // Only explicit edits override the current wallet account, even after reconnecting.
  const [draft, setDraft] = useState({ parent: zeroAddress, defaultDelegate: zeroAddress });

  return <main>
    <header>
      <a href="#/">Topic Democracy</a>
      {connection && <span>Anvil · 31337</span>}
    </header>
    {connection && <p className="sender">Sending from <code>{connection.account}</code></p>}
    <section>
      {error || connection === null ? <>
        {error && <p role="alert">{error}</p>}
        <button type="button" onClick={error ? retry : requestAccess}>{error ? 'Retry' : 'Connect wallet'}</button>
      </> : !connection ? <p role="status">Connecting to wallet…</p>
        : !address ? <DelegationFactoryUI connection={connection} draft={draft} setDraft={setDraft} />
        : !isAddress(address) || address === zeroAddress ? <p role="alert">Invalid delegation address.</p>
        : <DelegationUI key={address} address={address} connection={connection} />}
    </section>
  </main>;
}
