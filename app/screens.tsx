import { Fragment, lazy, Suspense, useState } from 'react';
import { ArrowDownRight, ArrowRight, BookOpen, ChevronRight, FileText, GitBranch, Landmark, Layers3, Plus, Search, ShieldCheck, UsersRound, Vote } from 'lucide-react';
import { concatHex, zeroAddress, zeroHash } from 'viem';
import type { Address } from 'viem';
import { cidForDigest } from '../storage/manifest.ts';
import { useGovernance } from './governance.tsx';
import { outcomes, same, shorten } from './model.ts';
import type { DemocracyItem, Directory, ProposalItem, TopicItem } from './model.ts';
const DelegationForm = lazy(() => import('./actions-ui/DelegationForm.tsx').then(m => ({ default: m.DelegationForm })));
const ProposalActions = lazy(() => import('./actions-ui/ProposalActions.tsx').then(m => ({ default: m.ProposalActions })));
const ProposalForm = lazy(() => import('./actions-ui/ProposalForm.tsx').then(m => ({ default: m.ProposalForm })));
const SpawnForm = lazy(() => import('./actions-ui/SpawnForm.tsx').then(m => ({ default: m.SpawnForm })));

const path = (d: Address) => '#/democracy/' + d;
export function TrustMap() {
  return <div className="trust-map" role="img" aria-label="Each democracy has one approval delegation and one veto delegation">
    <div className="map-root"><Landmark size={25}/><span>Democracy</span></div><div className="wires" />
    <div className="map-nodes"><span><Vote size={17}/> Approval</span><span><ShieldCheck size={17}/> Veto</span></div>
  </div>;
}
function Hero() {
  return <section className="hero"><div><h2>A network of<br/><em>democracies.</em></h2>
    <p>Explore communities, follow delegated trust, and take part in decisions on-chain.</p>
    <a className="hero-button" href="#/democracies">Explore democracies <ArrowRight size={16}/></a>
    </div><TrustMap/></section>;
}
export function Heading({ title, children }: { title: string; children?: React.ReactNode }) {
  return <header className="page-heading"><h1>{title}</h1>{children}</header>;
}
export function Blank({ children }: { children: React.ReactNode }) {
  return <div className="blank">{children}</div>;
}
function StatCards({ data }: {data?: Directory}) {
  return <div className="stats">{[
    { label: 'Democracies', count: data?.democracies.length, icon: Landmark, href: '#/democracies' },
    { label: 'Governed topics', count: data?.topics.length, icon: Layers3, href: '#/topics' },
    { label: 'Proposals', count: data?.proposals.length, icon: FileText, href: '#/proposals' },
  ].map(s => <a className="stat" key={s.label} href={s.href}><div><s.icon size={19}/><ArrowDownRight size={14}/></div>
    <strong>{s.count?.toLocaleString() ?? '—'}</strong><span>{s.label}</span></a>)}</div>;
}
export function Offline({ message, retry, busy, page }: { message: string; retry: () => void; busy: boolean; page: string }) {
  const overview = page === 'overview';
  return <><Heading title={overview ? 'Governance overview' : page[0].toUpperCase() + page.slice(1)}/>{overview && <><Hero/><StatCards/></>}<section className="panel"><h2>Network connection</h2>
    <p role="status">{message || 'Reading the deployment manifest…'}</p><button onClick={retry} disabled={busy}>Retry connection</button></section></>;
}
function SectionTitle({ title, href }: {title: string; href?: string}) {
  return <div className="section-title"><h2>{title}</h2>{href && <a href={href}>View all <ArrowRight size={14}/></a>}</div>;
}
function DemocracyRows({ items }: {items: DemocracyItem[]}) {
  const { democracies, topics } = useGovernance();
  if (!items.length) return <Blank>No democracies match this view.</Blank>;
  return <div className="ledger">{items.map(d => { const count = topics.filter(t => same(t.democracy,d.address)).length; return <a className="ledger-row" key={d.address} href={path(d.address)}>
    <span className={'row-icon ' + (d.parent !== zeroAddress ? 'branch-icon' : '')}>{d.parent === zeroAddress ? <Landmark/> : <GitBranch/>}</span>
    <span className="row-main"><strong>{d.title}</strong><small>{d.parent === zeroAddress ? 'Independent root' : 'Child of ' + (democracies.find(p => same(p.address,d.parent))?.title ?? shorten(d.parent))}</small></span>
    <span className="row-count">{count} {count === 1 ? 'topic' : 'topics'}</span><ChevronRight size={17}/></a>; })}</div>;
}
function ProposalRows({ items }: {items: ProposalItem[]}) {
  const { democracies } = useGovernance();
  if (!items.length) return <Blank><FileText size={22}/>No proposals in this view.</Blank>;
  return <div className="ledger">{items.map(p => <a className="ledger-row" key={p.approval} href={path(p.democracy) + '/proposal/' + p.approval}>
    <span className="row-icon"><FileText/></span><span className="row-main"><strong>{p.title}</strong><small>{democracies.find(d => same(d.address,p.democracy))?.title}</small></span>
    <span className="pill">{p.settled === undefined ? 'Open' : outcomes[p.settled]}</span><ChevronRight size={17}/></a>)}</div>;
}
export function Overview() {
  const ctx = useGovernance();
  return <><Heading title="Governance overview"/><Hero/><StatCards data={ctx.loading ? undefined : ctx}/>
    <section><SectionTitle title="Democracies" href="#/democracies"/><DemocracyRows items={ctx.democracies.slice(-4).reverse()}/></section>
    <section><SectionTitle title="Recent proposals" href="#/proposals"/><ProposalRows items={ctx.proposals.slice(-5).reverse()}/></section></>;
}
export function Browse({ page }: {page: string}) {
  const ctx = useGovernance();
  const [query, setQuery] = useState('');
  const matches = (...values: string[]) => values.some(v => v.toLowerCase().includes(query.trim().toLowerCase()));
  const isDem = page === 'democracies', isProp = page === 'proposals', isDelegation = page === 'delegations';
  const root = ctx.democracies.find(d => same(d.address,ctx.addresses.Democracy));
  const title = isDem ? 'Democracies' : isProp ? 'Proposals' : isDelegation ? 'Delegations' : 'Governed topics';
  return <><Heading title={title}>{isDem && root && <a className="button primary" href={path(root.address) + '/spawn'}><Plus size={16}/>Spawn sub-democracy</a>}</Heading>
    <label className="search"><Search size={17}/><input placeholder={'Search ' + title.toLowerCase()} aria-label={'Search ' + title.toLowerCase()} value={query} onChange={e => setQuery(e.target.value)}/></label>
    {isDem ? <DemocracyRows items={ctx.democracies.filter(d => matches(d.title,d.address))}/> : isProp ? <ProposalRows items={ctx.proposals.filter(p => matches(p.title,p.approval,p.veto)).reverse()}/> :
      <TopicRows items={ctx.topics.filter(t => matches(t.title,t.id,t.democracy,ctx.democracies.find(d => same(d.address,t.democracy))?.title ?? ''))} delegations={isDelegation}/>}</>;
}
function TopicRows({ items, delegations = false }: {items: TopicItem[]; delegations?: boolean}) {
  const { democracies } = useGovernance();
  if (!items.length) return <Blank>No topics match this view.</Blank>;
  return <div className="ledger">{items.map(t => <a className="ledger-row" key={t.democracy + t.id} href={path(t.democracy) + '/topic/' + t.id + (delegations ? '/delegate' : '')}>
    <span className="row-icon">{delegations ? <UsersRound/> : <BookOpen/>}</span><span className="row-main"><strong>{t.title}</strong><small>{democracies.find(d => same(d.address,t.democracy))?.title}</small></span>
    <span className="row-count">{delegations ? 'Manage delegation' : 'View topic'}</span><ChevronRight size={17}/></a>)}</div>;
}
function ManifestInfo({ item }: {item: DemocracyItem | TopicItem | ProposalItem}) {
  if (item.digest === zeroHash) return null;
  return <details className="metadata"><summary>Manifest details</summary><p>{item.metadataError ?? (item.manifest ? 'Content hash verified' : 'Loading manifest…')}</p>
    <code>{cidForDigest(item.digest)}</code></details>;
}
function TrustSources({ topic, democracy }: {topic: TopicItem; democracy: DemocracyItem}) {
  const roots = topic.id === zeroHash ? democracy.launch : undefined;
  return <div className="trust-sources">{[{ name:'Approval', addr:topic.approveDelegation, role:roots?.approval, icon:Vote },{ name:'Veto', addr:topic.vetoDelegation, role:roots?.veto, icon:ShieldCheck }].map(s =>
    <div key={s.name}><s.icon size={19}/><strong>{s.name} delegation</strong><code>{s.addr}</code>
      {s.role && <p>{!s.role.specialize ? 'Reuses this delegation directly.' : s.role.source === zeroAddress ? 'Starts a fresh trust network.' : <>Inherits from <code>{s.role.source}</code>.</>}
      {s.role.specialize && s.role.defaultDelegate !== zeroAddress && <> Initial default delegate <code>{s.role.defaultDelegate}</code>.</>}</p>}</div>)}</div>;
}
function ProposalDetail({ d, p }: {d: DemocracyItem; p: ProposalItem}) {
  const { action, parameter } = p;
  return <><Heading title={p.title}/><p className="lead">{p.manifest?.description}</p>
    <div className="section-title"><h2>Proposed action</h2><span className="pill">{p.settled === undefined ? 'Open' : outcomes[p.settled]}</span></div>
    <section className="panel">{action ? <><dl><dt>Destination</dt><dd><code>{action.destination}</code></dd>
      <dt>{parameter ? 'Function selector' : 'Calldata'}</dt><dd><code>{action.data}</code></dd>
      {parameter && action.signature && <><dt>Signature claim</dt><dd><code>{action.signature}</code></dd></>}
      {parameter?.values.map((value, i) => <Fragment key={value}>
        <dt>Option {i + 1}</dt><dd><code>{value}</code>
          <div>As uint256 <code>{BigInt(value).toString()}</code></div>
          <details><summary>Exact calldata</summary><code>{concatHex([action.data, value])}</code></details>
        </dd>
      </Fragment>)}
      {parameter?.selected && <><dt>{p.settled === 0 ? 'Executed value' : 'Selected value'}</dt><dd><code>{parameter.selected}</code></dd></>}
    </dl>{parameter && action.signature && <p className="muted">This name is a manifest claim. The target contract ABI is not verified.</p>}</> : <p>Action details unavailable.</p>}
      {!p.verified && <p role="status">Signing is disabled until the manifest and all on-chain action hashes are verified.</p>}<ManifestInfo item={p}/></section>
    <Suspense fallback={<Blank>Loading voting controls…</Blank>}>
      {/* A replacement block can reuse the same action and track addresses with a different manifest. */}
      <ProposalActions key={p.approval + ':' + p.creationBlockHash} democracy={d} proposal={p} verified={p.verified}/>
    </Suspense>
  </>;
}
export function Community({ parts }: {parts: string[]}) {
  const ctx = useGovernance();
  const [,addr,view,id,sub] = parts;
  const d = ctx.democracies.find(i => same(i.address, addr ?? ''));
  if (!d) return <Blank>{ctx.loading ? 'Loading democracy…' : 'Democracy not found on this network.'}</Blank>;
  const topics = ctx.topics.filter(t => same(t.democracy,d.address));
  const topic = topics.find(t => same(t.id,view === 'topic' ? id ?? '' : zeroHash));
  if (!topic) return <Blank>Topic not found on this network.</Blank>;
  const mode = view === 'topic' ? sub : view;
  const base = path(d.address) + '/topic/' + topic.id;
  const back = <a className="back" href={path(d.address)}><ChevronRight size={14}/>{d.title}</a>;
  if (view === 'proposal') {
    const p = ctx.proposals.find(i => same(i.democracy,d.address) && same(i.approval,id ?? ''));
    return <>{back}{p ? <ProposalDetail d={d} p={p}/> : <Blank>Proposal not found on this network.</Blank>}</>;
  }
  if (mode === 'spawn' || mode === 'new' || mode === 'delegate') {
    return <>{back}<Heading title={mode === 'spawn' ? 'Spawn sub-democracy' : mode === 'new' ? 'New proposal' : 'Manage delegation'}/>
      <div className="form-panel"><Suspense fallback={<Blank>Loading form…</Blank>}>{mode === 'spawn' ? <SpawnForm democracy={d} topic={topic}/> : mode === 'new' ? <ProposalForm democracy={d} topic={topic}/> : <DelegationForm democracy={d} topic={topic}/>}</Suspense></div></>;
  }
  const isTopic = view === 'topic';
  const item = isTopic ? topic : d;
  const parent = ctx.democracies.find(i => same(i.address,d.parent));
  return <>{isTopic ? back : <a href="#/democracies" className="back"><ChevronRight size={14}/>Democracies</a>}
    <Heading title={item.title}/>{item.manifest?.description && <p className="lead">{item.manifest.description}</p>}
    <div className="id-line"><Landmark size={16}/><code>{isTopic ? topic.id : d.address}</code></div>
    {!isTopic && d.parent !== zeroAddress && <p>Spawned from {parent ? <a href={path(parent.address) + '/topic/' + d.parentTopic}>{parent.title}</a> : <code>{d.parent}</code>}</p>}
    <div className="actions-bar"><a href={base + '/new'} className="button primary"><Plus size={16}/>New proposal</a>
      <a href={base + '/spawn'} className="button"><GitBranch size={16}/>Spawn sub-democracy</a><a href={base + '/delegate'} className="button"><UsersRound size={16}/>Manage delegation</a></div>
    <section><SectionTitle title="Delegated trust"/><TrustSources topic={topic} democracy={d}/></section>
    {isTopic ? <><section className="panel"><h2>Topic rules</h2><dl>{topic.id !== zeroHash && <><dt>Parent topic</dt><dd><a href={path(d.address) + '/topic/' + topic.parent}>{topics.find(t => t.id === topic.parent)?.title ?? shorten(topic.parent)}</a></dd></>}
      <dt>Quorum</dt><dd>{['Qualified majority','Absolute majority','Simple majority'][topic.quorum]}</dd><dt>Proposal stake</dt><dd>{topic.stake.toString()} token base units</dd>
      <dt>Voting schedule</dt><dd>{String(topic.startDelay)} blocks to start · {String(topic.votingDelay)} voting · {String(topic.tabulationDelay || 1n)} tabulation</dd></dl></section>
      {topics.some(t => t.id !== topic.id && t.parent === topic.id) && <section><SectionTitle title="Child topics"/><TopicRows items={topics.filter(t => t.id !== topic.id && t.parent === topic.id)}/></section>}</> :
      <><section><SectionTitle title="Governed topics"/><TopicRows items={topics}/></section><section><SectionTitle title="Sub-democracies"/><DemocracyRows items={ctx.democracies.filter(i => same(i.parent,d.address))}/></section></>}
    <section><SectionTitle title="Proposals"/><ProposalRows items={ctx.proposals.filter(p => same(p.democracy,d.address) && (!isTopic || same(p.topic,topic.id))).reverse()}/></section>
    <ManifestInfo item={item}/></>;
}
