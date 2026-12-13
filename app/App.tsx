import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowRight, BookOpen, Box, ChevronDown, FileText, Home, Menu, Network as NetworkIcon, RefreshCw, UsersRound, Wallet, X } from 'lucide-react';
import { GovernanceProvider, errorMessage, useGovernance } from './governance.tsx';
import { listNetworks, loadDeployment, local } from './config.ts';
import type { Deployment, Network } from './config.ts';
import { Blank, Browse, Community, Offline, Overview } from './screens.tsx';
import { WalletButton, WalletProvider } from './Wallet.tsx';
import { language, number, setLanguage, t } from './locale.ts';

function links() {
  return [
    ['overview', t('Overview', 'Visão geral'), Home],
    ['democracies', t('Democracies', 'Democracias'), NetworkIcon],
    ['topics', t('Topics', 'Tópicos'), BookOpen],
    ['proposals', t('Proposals', 'Propostas'), FileText],
    ['delegations', t('Delegations', 'Delegações'), UsersRound],
  ] as const;
}
function readHash() { return window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean); }
function activeSection(parts: string[]) {
  if (parts[0] !== 'democracy') return parts[0] ?? 'overview';
  switch (parts.at(-1)) {
    case 'delegate': return 'delegations';
    case 'spawn': return 'democracies';
    case 'new': return 'proposals';
  }
  return parts[2] === 'proposal' ? 'proposals' : parts[2] === 'topic' ? 'topics' : 'democracies';
}
function Brand({ close }: { close?: () => void }) {
  return <a className="brand" href="#/overview" onClick={close}>
    <svg aria-hidden="true" width="30" height="30" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.4" fill="white">
      <path d="M12 2 21 7V17L12 22 3 17V7ZM3 7 12 12 21 7M12 12V22" fill="none"/>
      {[[12,2],[21,7],[21,17],[12,22],[3,17],[3,7]].map(([x,y]) => <circle key={x+'-'+y} cx={x} cy={y} r="1.7"/>)}
    </svg>
    <span>GOV.BLOCK<small>{t('Participatory governance', 'Governança Participativa')}</small></span>
  </a>;
}
interface FrameProps {
  networks: Network[];
  network: Network;
  select: (network: Network) => void;
  parts: string[];
  switchLanguage: () => void;
}
function Frame({ networks, network, select, parts, walletEnabled, switchLanguage, block, children }: FrameProps & {
  walletEnabled?: boolean; block?: bigint; children: ReactNode;
}) {
  const menu = useRef<HTMLDialogElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const main = useRef<HTMLElement>(null);
  const previousRoute = useRef(parts);
  const page = activeSection(parts);
  const items = links();
  const name = items.find(([id]) => id === page)?.[1];
  const close = () => menu.current?.close();
  useEffect(() => {
    close();
    document.title = name ? name + ' · GOV.BLOCK' : 'GOV.BLOCK';
    if (previousRoute.current !== parts) {
      previousRoute.current = parts;
      main.current?.focus({ preventScroll: true });
    }
  }, [parts, name]);
  const nav = <nav aria-label={t('Main navigation', 'Navegação principal')}>
    {items.map(([id, label]) => <a key={id} href={'#/' + id} aria-current={id === page ? 'page' : undefined} onClick={close}>{label}</a>)}
  </nav>;
  const networkPicker = <label className="network-switch">
    <span className={block === undefined ? 'signal muted' : 'signal'}/>
    <select aria-label={t('Active network', 'Rede ativa')} value={network.manifest} onChange={e => {
      const selected = networks.find(n => n.manifest === e.target.value);
      if (selected && selected !== network) { close(); select(selected); }
    }}>{networks.map(n => <option key={n.manifest} value={n.manifest}>{n.name}</option>)}</select>
    <ChevronDown size={13}/>
  </label>;
  const blockLabel = <span className="block"><Box size={14}/>{block === undefined ? t('Offline', 'Sem sinal') :
    t('Block #', 'Bloco #') + number(block)}</span>;
  const localeButton = <button className="locale" onClick={switchLanguage} lang={language === 'en' ? 'pt-BR' : 'en'}
    aria-label={t('PT — Mudar para português', 'EN — Switch to English')}>{t('PT', 'EN')}</button>;
  return <>
    <a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
      {t('Skip to content', 'Ir para o conteúdo')}
    </a>
    <header className="topbar">
      <div className="bar-inner">
        <Brand/>{nav}
        <div className="mobile-tools">{localeButton}<button className="icon-button" aria-haspopup="dialog" aria-expanded={menuOpen} aria-controls="mobile-menu"
          aria-label={t('Open navigation', 'Abrir menu')} onClick={e => {
            e.currentTarget.focus();
            menu.current?.showModal();
            setMenuOpen(true);
          }}><Menu/></button></div>
        <div className="top-controls">
          {networkPicker}{blockLabel}{walletEnabled ? <WalletButton/> : <button disabled><Wallet size={15}/>{t('Connect wallet', 'Conectar carteira')}</button>}{localeButton}
        </div>
      </div>
    </header>
    <dialog ref={menu} id="mobile-menu" className="drawer" onClose={() => setMenuOpen(false)} aria-label={t('Navigation', 'Navegação')} onClick={e => {
      if (e.target === e.currentTarget && e.clientX > e.currentTarget.getBoundingClientRect().right) close();
    }}>
      <div className="drawer-content">
        <header className="section-title"><Brand close={close}/><button className="icon-button"
          aria-label={t('Close navigation', 'Fechar menu')} onClick={close}><X/></button></header>
        {nav}
        <section><h2>{t('Network and account', 'Rede e conta')}</h2>
          {networkPicker}{blockLabel}{walletEnabled && <WalletButton beforeOpen={close}/>}
        </section>
      </div>
    </dialog>
    <main ref={main} id="main" tabIndex={-1}>{children}</main>
    {parts.length > 0 && page !== 'overview' && parts.at(-1) !== 'new' && parts.at(-1) !== 'spawn' &&
      <nav className="mobile-destinations" aria-label={t('Quick access', 'Acesso rápido')}>
        {items.map(([id, label, Icon]) => <a key={id} href={'#/' + id} aria-current={id === page ? 'page' : undefined}>
          <Icon size={18}/>{label}
        </a>)}
      </nav>}
  </>;
}

function Connected(props: FrameProps) {
  const ctx = useGovernance();
  const page = props.parts[0] ?? 'overview';
  return <WalletProvider><Frame {...props} walletEnabled block={ctx.loading || ctx.error ? undefined : ctx.currentBlock}>
    {ctx.walletError && <div className="notice" role="status">{ctx.walletError}</div>}
    {ctx.error && <div className="notice" role="alert">{ctx.error}
      <button onClick={ctx.refresh}><RefreshCw size={14}/>{t('Retry', 'Tentar novamente')}</button></div>}
    {page === 'overview' ? <Overview/> : page === 'democracy' ? <Community key={props.parts.join('/')} parts={props.parts}/> :
      links().some(([id]) => id === page) ? <Browse key={page} page={page}/> :
        <Blank>{t('Page not found.', 'Página não encontrada.')} <a href="#/overview">{t('Return to overview', 'Voltar à visão geral')} <ArrowRight size={15}/></a></Blank>}
  </Frame></WalletProvider>;
}

export function App() {
  const [, renderLanguage] = useState(language);
  function switchLanguage() {
    setLanguage(language === 'en' ? 'pt-BR' : 'en');
    renderLanguage(language);
  }
  const [networks, setNetworks] = useState<Network[]>([local]);
  const [network, select] = useState<Network>(local);
  const [parts, setParts] = useState(readHash);
  const [config, setConfig] = useState<Deployment>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(true);
  const [catalogReady, setCatalogReady] = useState(false);
  useEffect(() => { const move = () => { setParts(readHash()); window.scrollTo(0,0); }; window.addEventListener('hashchange',move); return () => window.removeEventListener('hashchange',move); }, []);
  useEffect(() => {
    let live = true;
    if (catalogReady) return;
    listNetworks().then(list => { if (live) { setNetworks(list); select(list[0]); setCatalogReady(true); } })
      .catch(e => { if (live) { setError(errorMessage(e)); setBusy(false); } });
    return () => { live = false; };
  }, [catalogReady, revision]);
  useEffect(() => {
    if (!catalogReady) return;
    let live = true; setConfig(undefined); setError(''); setBusy(true);
    loadDeployment(network).then(value => { if (live) setConfig(value); })
      .catch(e => { if (live) setError(errorMessage(e)); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [network, revision, catalogReady]);
  const frame = { networks, network, switchLanguage, select: (n: Network) => { setConfig(undefined); select(n); window.location.hash = '/overview'; }, parts };
  if (!config) {
    const section = activeSection(parts);
    const heading = section === 'overview' ? undefined : links().find(([id]) => id === section)?.[1];
    return <Frame {...frame}><Offline message={error} busy={busy} heading={heading} retry={() => setRevision(x => x+1)}/></Frame>;
  }
  return <GovernanceProvider key={network.manifest} config={config} name={network.name}><Connected {...frame}/></GovernanceProvider>;
}
