import { createContext, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowRight, ChevronRight, LogOut, Wallet, X } from 'lucide-react';
import { useGovernance } from './governance.tsx';
import { t } from './locale.ts';
import { shorten } from './model.ts';

const WalletUI = createContext<{ busy: boolean; open: () => void } | null>(null);

// All entry points share the provider picker and one pending wallet request.
export function WalletProvider({ children }: { children: ReactNode }) {
  const { providers, connect, disconnect, account, walletError } = useGovernance();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  async function request(id?: string) {
    if (busy) return;
    setBusy(true);
    try {
      await connect(id);
      dialog.current?.close();
    } catch { /* The governance provider reports the wallet error. */ }
    finally { setBusy(false); }
  }
  function open() {
    if (!account && providers.length === 1) void request(providers[0].id);
    else dialog.current?.showModal();
  }
  return <WalletUI.Provider value={{ busy, open }}>
    {children}
    <dialog className="wallet-dialog" ref={dialog} aria-labelledby="wallet-title">
      <header className="section-title">
        <h2 id="wallet-title">{account ? t('Connected account', 'Conta conectada') : t('Connect wallet', 'Conectar carteira')}</h2>
        <button type="button" className="icon-button" aria-label={t('Close', 'Fechar')} onClick={() => dialog.current?.close()}><X/></button>
      </header>
      {account ? <>
        <code>{account}</code>
        <button className="disconnect" onClick={() => { disconnect(); dialog.current?.close(); }}>
          <LogOut size={16}/>{t('Disconnect wallet', 'Desconectar carteira')}
        </button>
      </> : <>
        <p>{providers.length ? t('Choose a wallet to participate.', 'Escolha uma carteira para participar.') :
          t('No wallet detected. Enable an Ethereum wallet in this browser to sign or keep exploring in read-only mode.',
            'Nenhuma carteira detectada. Ative uma carteira Ethereum neste navegador para assinar ou continue no modo de leitura.')}</p>
        {providers.map(p => <button key={p.id} className="provider" disabled={busy} onClick={() => void request(p.id)}>
          <Wallet size={18}/>{p.id === 'injected' ? t('Browser wallet', 'Carteira do navegador') : p.name}<ChevronRight size={16}/>
        </button>)}
        {walletError && <p className="notice" role="alert">{walletError}</p>}
      </>}
    </dialog>
  </WalletUI.Provider>;
}

export function WalletButton({ inline = false, beforeOpen }: { inline?: boolean; beforeOpen?: () => void }) {
  const { account } = useGovernance();
  const ui = useContext(WalletUI)!;
  return <button type="button" disabled={ui.busy} title={account} onClick={() => {
    // Close the drawer before showModal saves the active element for focus restoration.
    beforeOpen?.();
    ui.open();
  }}
    className={inline ? 'link-button' : account ? 'wallet connected' : 'wallet primary'}>
    {!inline && (account ? <span className="signal"/> : <Wallet size={15}/>)}
    {ui.busy ? t('Connecting…', 'Conectando…') : account ? shorten(account) : t('Connect wallet', 'Conectar carteira')}
    {inline && <ArrowRight size={15}/>}
  </button>;
}
