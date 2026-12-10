import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, ChevronDown, FileText, Globe2, Landmark, Layers3, LayoutDashboard, Menu, RefreshCw, UsersRound, Wallet, X } from 'lucide-react';
import { GovernanceProvider, errorMessage, useGovernance } from './governance.tsx';
import { listNetworks, loadDeployment, local } from './config.ts';
import type { Deployment, Network } from './config.ts';
import { Blank, Browse, Community, Offline, Overview } from './screens.tsx';
import { shorten } from './model.ts';

const links = [
  { id:'overview', name:'Overview', icon:LayoutDashboard }, { id:'democracies', name:'Democracies', icon:Landmark },
  { id:'topics', name:'Topics', icon:Layers3 }, { id:'proposals', name:'Proposals', icon:FileText }, { id:'delegations', name:'Delegations', icon:UsersRound },
];
function readHash() { return window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean); }
interface FrameProps { networks: Network[]; network: Network; select: (network: Network) => void; parts: string[] }
function Frame({ networks, network, select, parts, wallet, block, children }: FrameProps & { wallet?: ReactNode; block?: bigint; children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const page = parts[0] === 'democracy' ? 'democracies' : parts[0] ?? 'overview';
  const name = links.find(l => l.id === page)?.name ?? 'Workspace';
  useEffect(() => { setMenu(false); document.title = name + ' · Topic Democracy'; }, [parts, name]);
  return <div className="layout"><a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to content</a>
    <aside className={menu ? 'sidebar opened' : 'sidebar'}>
      <a className="brand" href="#/overview"><span className="brand-icon"><Landmark size={24} strokeWidth={1.65}/></span><span>Topic<span>Democracy</span></span></a>
      <nav aria-label="Workspace">{links.map(l => <a key={l.id} href={'#/' + l.id} aria-current={l.id === page ? 'page' : undefined} onClick={() => setMenu(false)}><l.icon size={18}/>{l.name}</a>)}</nav>
      <div className="sidebar-foot"><span className={block === undefined ? 'signal muted' : 'signal'}/><div><strong>{network.name}</strong><small>{block === undefined ? 'Awaiting connection' : 'Block ' + block.toLocaleString()}</small></div><Activity size={16}/></div>
    </aside>
    {menu && <button className="scrim" aria-label="Close navigation" onClick={() => setMenu(false)}/>}
    <div className="workspace"><header className="topbar"><div className="breadcrumb"><button className="mobile-toggle" aria-expanded={menu} aria-label={menu ? 'Close navigation' : 'Open navigation'} onClick={() => setMenu(!menu)}>{menu ? <X/> : <Menu/>}</button>
      <span>Workspace</span><b>/</b><strong>{name}</strong></div>
      <div className="top-controls"><label className="network-switch"><Globe2 size={15}/><select aria-label="Active network" value={network.manifest} onChange={e => { const selected = networks.find(n => n.manifest === e.target.value); if (selected) select(selected); }}>
        {networks.map(n => <option key={n.manifest} value={n.manifest}>{n.name}</option>)}</select><ChevronDown size={12}/></label>
      {wallet ?? <button disabled><Wallet size={15}/>Connect wallet</button>}</div></header>
      <main id="main" tabIndex={-1}>{children}</main></div></div>;
}
function Connected(props: FrameProps) {
  const ctx = useGovernance();
  const [providerId, setProviderId] = useState('');
  const [busy, setBusy] = useState(false);
  const page = props.parts[0] ?? 'overview';
  async function connect() { setBusy(true); try { await ctx.connect(providerId); } catch { /* Rendered by the provider. */ } finally { setBusy(false); } }
  const wallet = <>{ctx.providers.length > 1 && <select aria-label="Wallet provider" value={providerId || ctx.providers[0].id} onChange={e => setProviderId(e.target.value)}>{ctx.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
    <button className="wallet" disabled={busy} onClick={connect} title={ctx.account}><Wallet size={15}/>{busy ? 'Connecting…' : ctx.account ? shorten(ctx.account) : 'Connect wallet'}</button></>;
  return <Frame {...props} wallet={wallet} block={ctx.loading || ctx.error ? undefined : ctx.currentBlock}>
    {ctx.walletError && <div className="notice" role="status">{ctx.walletError}</div>}
    {ctx.error && <div className="notice" role="alert">{ctx.error}<button onClick={ctx.refresh}><RefreshCw size={14}/>Retry</button></div>}
    {page === 'overview' ? <Overview/> : page === 'democracy' ? <Community key={props.parts.join('/')} parts={props.parts}/> :
      links.some(l => l.id === page) ? <Browse key={page} page={page}/> : <Blank>Page not found. <a href="#/overview">Return to overview</a></Blank>}
  </Frame>;
}
export function App() {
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
  const frame = { networks, network, select: (n: Network) => { setConfig(undefined); select(n); window.location.hash = '/overview'; }, parts };
  if (!config) return <Frame {...frame}><Offline message={error} busy={busy} page={parts[0] || 'overview'} retry={() => setRevision(x => x+1)}/></Frame>;
  return <GovernanceProvider key={network.manifest} config={config} name={network.name}><Connected {...frame}/></GovernanceProvider>;
}
