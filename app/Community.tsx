import { lazy, Suspense, useState } from 'react';
import { ArrowLeft, Code2, GitBranch, Plus, ShieldCheck, UsersRound, Vote } from 'lucide-react';
import { zeroAddress, zeroHash } from 'viem';
import { cidForDigest } from '../storage/manifest.ts';
import { useGovernance } from './governance.tsx';
import { useDelegations } from './actions-ui/useDelegations.ts';
import { blocks, number, t, votingWindow } from './locale.ts';
import { proposalPhase, same, shorten } from './model.ts';
import type { DemocracyItem, ProposalItem, TopicItem } from './model.ts';
import {
  Blank, Choices, DemocracyRows, Heading, path, proposalOptions, ProposalRows, quorum, Representative,
  SectionTitle, Status, title, topicPath, TopicRows,
} from './records.tsx';

const DelegationForm = lazy(() => import('./actions-ui/DelegationForm.tsx').then(m => ({ default: m.DelegationForm })));
const ProposalActions = lazy(() => import('./actions-ui/ProposalActions.tsx').then(m => ({ default: m.ProposalActions })));
const ProposalForm = lazy(() => import('./actions-ui/ProposalForm.tsx').then(m => ({ default: m.ProposalForm })));
const SpawnForm = lazy(() => import('./actions-ui/SpawnForm.tsx').then(m => ({ default: m.SpawnForm })));

function ManifestInfo({ item }: { item: DemocracyItem | TopicItem | ProposalItem }) {
  if (item.digest === zeroHash) return null;
  return <details className="metadata">
    <summary>{t('Manifest details', 'Detalhes do manifesto')}</summary>
    <p>{item.metadataError ?? (item.manifest ? t('Content hash verified', 'Hash do conteúdo verificado') :
      t('Loading manifest…', 'Carregando manifesto…'))}</p>
    <code>{cidForDigest(item.digest)}</code>
  </details>;
}

function TrustSources({ topic, democracy }: { topic: TopicItem; democracy: DemocracyItem }) {
  const { account } = useGovernance();
  const { choices: representatives } = useDelegations([topic]);
  const roots = topic.id === zeroHash ? democracy.launch : undefined;
  const roles = [
    { name: t('Approval delegation', 'Delegação de aprovação'), addr: topic.approveDelegation, role: roots?.approval, icon: Vote },
    { name: t('Veto delegation', 'Delegação de veto'), addr: topic.vetoDelegation, role: roots?.veto, icon: ShieldCheck },
  ];
  return <div className="trust-sources">{roles.map(({ name, addr, role, icon: Icon }) =>
    <div key={addr + name}>
      <strong><Icon size={16}/>{name}</strong>
      {account && <Representative address={representatives.get(addr)} owner={account}/>}
      <details>
        <summary>{t('Contract', 'Contrato')} {shorten(addr)}</summary><code>{addr}</code>
        {role && <p>{!role.specialize ? t('Reuses this delegation directly.', 'Reutiliza esta delegação diretamente.') :
          role.source === zeroAddress ? t('Starts a fresh trust network.', 'Inicia uma nova rede de confiança.') :
          <>{t('Inherits from ', 'Herdada de ')}<code>{role.source}</code>.</>}
          {role.specialize && role.defaultDelegate !== zeroAddress && <>
            {t(' Initial default delegate ', ' Representante inicial ')}<code>{role.defaultDelegate}</code>.</>}</p>}
      </details>
    </div>)}</div>;
}

function ProposalDetail({ democracy, proposal, topic }: { democracy: DemocracyItem; proposal: ProposalItem; topic: TopicItem }) {
  const base = topicPath(topic);
  const { currentBlock } = useGovernance();
  return <>
    <div className="breadcrumbs">
      <a className="back" href={base}><ArrowLeft size={15}/>{title(topic)}</a>
      <span>/</span><a href={path(democracy.address)}>{title(democracy)}</a> / {shorten(proposal.approval)}
    </div>
    <section className="panel proposal-summary">
      <div className="actions-bar">
        <span>{title(democracy)} · {title(topic)}</span>
        {proposal.verified && <span className="pill success"><ShieldCheck size={14}/>{t('Verified content', 'Conteúdo verificado')}</span>}
      </div>
      <Heading name={title(proposal)} description={proposal.manifest?.description}/>
      {proposal.action ? <details>
        <summary><Code2 size={16}/> {t('Call data', 'Dados da chamada')} · {shorten(proposal.action.destination)}</summary>
        <dl><dt>{t('Destination', 'Destino')}</dt><dd><code>{proposal.action.destination}</code></dd>
          <dt>Calldata</dt><dd><code>{proposal.action.data}</code></dd></dl>
      </details> : <p>{t('Action details unavailable.', 'Detalhes da ação indisponíveis.')}</p>}
      {!proposal.verified && <p role="status" className="notice">{t('Signing is disabled until the manifest and both on-chain action hashes are verified.',
        'As assinaturas estão bloqueadas até a verificação do manifesto e dos dois hashes da ação na rede.')}</p>}
      <ManifestInfo item={proposal}/>
    </section>
    <div className="proposal-status">
      <div className="section-title"><h2>{t('Proposed action', 'Situação geral da proposta')}</h2><Status item={proposal} block={currentBlock}/></div>
      <a className="button" href={base + '/delegate'}><UsersRound size={16}/>{t('Manage delegation', 'Gerenciar delegação')}</a>
    </div>
    <Suspense fallback={<Blank>{t('Loading voting controls…', 'Carregando votação…')}</Blank>}>
      <ProposalActions democracy={democracy} proposal={proposal} verified={proposal.verified}/>
    </Suspense>
  </>;
}

function Rules({ topic }: { topic: TopicItem }) {
  const rules = [
    [t('Quorum', 'Quórum'), quorum(topic.quorum)],
    [t('Stake', 'Garantia'), number(topic.stake) + t(' base units', ' unidades mínimas')],
    [t('Start delay', 'Prazo até o início'), blocks(topic.startDelay)],
    [t('Approval', 'Aprovação'), votingWindow(topic.votingDelay)],
    ['Veto', votingWindow(topic.startDelay)],
    [t('Tabulation', 'Apuração'), blocks(topic.tabulationDelay || 1n)],
  ];
  return <section className="panel">
    <h2>{t('Topic rules', 'Regras e duração das fases')}</h2>
    <dl className="rules">{rules.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <small>{t('Approval ends and veto starts in the same block. Both include that block.',
      'A aprovação termina no mesmo bloco em que o veto começa. Esse bloco conta nas duas votações.')}</small>
  </section>;
}

export function Community({ parts }: { parts: string[] }) {
  const ctx = useGovernance();
  const [filter, setFilter] = useState('all');
  const [,addr,view,id,sub] = parts;
  const d = ctx.democracies.find(item => same(item.address, addr ?? ''));
  if (!d) return <Blank>{ctx.loading ? t('Loading democracy…', 'Carregando democracia…') :
    t('Democracy not found on this network.', 'Democracia não encontrada nesta rede.')}</Blank>;
  const topics = ctx.topics.filter(o => same(o.democracy, d.address));
  const isTopic = view === 'topic';
  const proposals = ctx.proposals.filter(o => same(o.democracy, d.address));
  const p = view === 'proposal' ? proposals.find(o => same(o.approval, id ?? '')) : undefined;
  const topic = topics.find(o => same(o.id, isTopic ? id ?? '' : p?.topic ?? zeroHash));
  if (!topic) return <Blank>{t('Topic not found on this network.', 'Tópico não encontrado nesta rede.')}</Blank>;
  const mode = isTopic ? sub : view;
  const base = topicPath(topic);
  const back = <a className="back" href={path(d.address)}><ArrowLeft size={15}/>{title(d)}</a>;
  if (view === 'proposal') {
    return p ? <ProposalDetail democracy={d} proposal={p} topic={topic}/> :
      <>{back}<Blank>{t('Proposal not found on this network.', 'Proposta não encontrada nesta rede.')}</Blank></>;
  }
  if (mode === 'spawn' || mode === 'new' || mode === 'delegate') {
    return <>
      <div className="breadcrumbs">{back}{isTopic && <> / <a href={base}>{title(topic)}</a></>}</div>
      <Heading name={mode === 'spawn' ? t('Spawn sub-democracy', 'Criar subdemocracia') :
        mode === 'new' ? t('New proposal', 'Nova proposta') : t('Manage delegation', 'Gerenciar delegação')}/>
      <div className="form-panel"><Suspense fallback={<Blank>{t('Loading form…', 'Carregando formulário…')}</Blank>}>
        {mode === 'spawn' ? <SpawnForm democracy={d} topic={topic}/> :
          mode === 'new' ? <ProposalForm democracy={d} topic={topic}/> : <DelegationForm democracy={d} topic={topic}/>}
      </Suspense></div>
    </>;
  }
  const item = isTopic ? topic : d;
  const parent = ctx.democracies.find(o => same(o.address, d.parent));
  const parentTopic = topics.find(o => o.id === topic.parent);
  const subtopics = isTopic ? topics.filter(o => o.id !== topic.id && o.parent === topic.id) : topics;
  const children = ctx.democracies.filter(o => same(o.parent, d.address) && (!isTopic || same(o.parentTopic, topic.id)));
  const records = proposals.filter(o => !isTopic || same(o.topic, topic.id)).reverse();
  const filtered = records.filter(o => filter === 'all' || proposalPhase(o, ctx.currentBlock) === filter);
  return <>
    <div className="breadcrumbs">
      {isTopic ? back : <a className="back" href="#/democracies"><ArrowLeft size={15}/>{t('Democracies', 'Democracias')}</a>}
      {!isTopic && parent && <> / <a href={path(parent.address) + '/topic/' + d.parentTopic}>{title(parent)}</a></>}
      {isTopic && topic.id !== zeroHash && parentTopic && <> / <a href={topicPath(parentTopic)}>{title(parentTopic)}</a></>}
      {' / '}{title(item)}
    </div>
    <section className="panel community-summary">
      <div className="community-intro">
        <div>
          <div className="actions-bar">
            <span className="pill info">{isTopic ? t('Topic', 'Tópico') : d.parent === zeroAddress ?
              t('Root democracy', 'Democracia raiz') : t('Sub-democracy', 'Subdemocracia')}</span>
            <code>{isTopic ? topic.id : d.address}</code>
          </div>
          <Heading name={title(item)} description={item.manifest?.description}/>
          {!isTopic && !parent && d.parent !== zeroAddress && <dl>
            <dt>{t('Parent democracy', 'Democracia de origem')}</dt><dd><code>{d.parent}</code></dd>
            <dt>{t('Parent topic', 'Tópico de origem')}</dt><dd><code>{d.parentTopic}</code></dd>
          </dl>}
        </div>
        <div className="actions-bar">
          <a href={base + '/new'} className="button primary"><Plus size={16}/>{t('New proposal', 'Nova proposta')}</a>
          <a href={base + '/spawn'} className="button"><GitBranch size={16}/>{t('Spawn sub-democracy', 'Criar subdemocracia')}</a>
          <a href={base + '/delegate'} className="button"><UsersRound size={16}/>{t('Manage delegation', 'Gerenciar delegação')}</a>
        </div>
      </div>
      <TrustSources topic={topic} democracy={d}/>
      <ManifestInfo item={item}/>
    </section>
    {isTopic && <Rules topic={topic}/>}
    <div className="community-columns">
      <div>
        <section><SectionTitle name={(isTopic ? t('Child topics', 'Subtópicos') : t('Governed topics', 'Tópicos governados')) + ' (' + subtopics.length + ')'}/>
          <TopicRows items={subtopics}/></section>
        {children.length > 0 && <section><SectionTitle name={t('Sub-democracies', 'Subdemocracias') + ' (' + children.length + ')'}/>
          <DemocracyRows items={children}/></section>}
      </div>
      <section>
        <SectionTitle name={t('Proposals', 'Propostas') + ' (' + records.length + ')'}/>
        {records.length > 0 && <Choices label={t('Filter proposals', 'Filtrar propostas')} options={proposalOptions()} value={filter} onChange={setFilter}/>}
        {!filtered.length && filter !== 'all' ? <Blank>
          {t('No proposals match this filter.', 'Nenhuma proposta corresponde a este filtro.')}
          <button onClick={() => setFilter('all')}>{t('Clear filter', 'Limpar filtro')}</button>
        </Blank> : <ProposalRows items={filtered} expanded/>}
      </section>
    </div>
  </>;
}
