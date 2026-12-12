import { useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, ChevronLeft, ChevronRight, Info, Plus, RefreshCw, Search, X } from 'lucide-react';
import { zeroAddress, zeroHash } from 'viem';
import { useGovernance } from './governance.tsx';
import { useDelegations } from './actions-ui/useDelegations.ts';
import { number, t } from './locale.ts';
import { proposalPhase, same, shorten } from './model.ts';
import type { Directory } from './model.ts';
import { Blank, Choices, DemocracyRows, Heading, path, proposalOptions, ProposalRows, SectionTitle, title, TopicRows } from './records.tsx';
import { WalletButton } from './Wallet.tsx';

export { Blank } from './records.tsx';
export { Community } from './Community.tsx';

function StatCards({ data }: { data?: Directory }) {
  const stats = [
    { name: t('Democracies', 'Democracias'), count: data?.democracies.length, href: '#/democracies',
      hint: t('Communities and councils', 'Comunidades e conselhos') },
    { name: t('Topics', 'Tópicos'), count: data?.topics.length, href: '#/topics',
      hint: t('Subjects governed by the community', 'Assuntos governados pela comunidade') },
    { name: t('Proposals', 'Propostas'), count: data?.proposals.length, href: '#/proposals',
      hint: t('Decisions recorded on chain', 'Decisões registradas em blockchain') },
  ];
  return <div className="stats">{stats.map(s => <a key={s.href} className="stat" href={s.href}>
    <span>{s.name}</span><strong>{s.count === undefined ? '—' : number(s.count)}</strong><small>{s.hint}</small>
    <ArrowRight size={19}/>
  </a>)}</div>;
}
function Loading() {
  return <div className="loading" role="status">
    <RefreshCw size={17}/>{t('Syncing with the network…', 'Sincronizando com a rede…')}
  </div>;
}
export function Offline({ message, retry, busy, heading }: { message: string; retry: () => void; busy: boolean; heading?: string }) {
  return <>
    <Heading name={heading ?? t('Governance overview', 'Visão geral')}/>
    {busy ? <Loading/> : <section className="blank connection-error">
      <AlertTriangle size={30}/><h2>{t('Network unavailable', 'Falha de conexão com a rede')}</h2>
      <p role="alert">{message}</p>
      <p>{t('Check the selected network and deployment, then try again.', 'Confira a rede selecionada e a configuração da aplicação.')}</p>
      <button className="primary" onClick={retry}><RefreshCw size={15}/>{t('Retry connection', 'Tentar novamente')}</button>
    </section>}
    {!heading && <StatCards/>}
  </>;
}
export function Overview() {
  const ctx = useGovernance();
  const ready = !ctx.loading && !!ctx.democracies.length;
  return <>
    {!ctx.account && ready && <aside className="readonly">
      <Info size={18}/><div>{t('You are in read-only mode. Connect a wallet to sign votes or send transactions.',
        'Você está explorando em modo de leitura. Conecte sua carteira para assinar votos ou enviar transações.')}
        <WalletButton inline/></div>
    </aside>}
    <Heading name={t('Governance overview', 'Visão geral')}
      description={t('Each proposal has two votes. Approval authorizes the proposed action. A successful veto blocks it.',
        'Cada proposta tem duas votações. A aprovação autoriza a ação proposta. Se o veto passar, a ação fica bloqueada.')}/>
    <StatCards data={ready ? ctx : undefined}/>
    {ctx.loading && <Loading/>}
    {ready && <div className="overview-columns">
      <section><SectionTitle name={t('Recent democracies', 'Democracias recentes')} href="#/democracies"/>
        <DemocracyRows items={ctx.democracies.slice(-4).reverse()}/></section>
      <section><SectionTitle name={t('Recent proposals', 'Propostas recentes')} href="#/proposals"/>
        <ProposalRows items={ctx.proposals.slice(-5).reverse()}/></section>
    </div>}
  </>;
}

const size = 10;
const normalize = (value: string) => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

export function Browse({ page }: { page: string }) {
  const ctx = useGovernance();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [offset, setOffset] = useState(0);
  const summary = useRef<HTMLParagraphElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const paging = useRef(false);
  const isDem = page === 'democracies', isProp = page === 'proposals', delegate = page === 'delegations';
  const { choices, block, loading: readingDelegations } = useDelegations(delegate ? ctx.topics : [], true);
  const root = ctx.democracies.find(d => same(d.address, ctx.addresses.Democracy));
  const [name, description] = isDem
    ? [t('Democracies', 'Democracias'), t('Browse communities and councils on this network.', 'Explore comunidades e conselhos registrados na rede.')]
    : isProp ? [t('Proposals', 'Propostas'), t('Follow voting, counting and final decisions.', 'Acompanhe propostas em votação, em apuração ou já finalizadas.')]
    : delegate ? [t('Delegations', 'Delegações'), t('Choose a topic to manage approval and veto separately.', 'Escolha um tópico para gerenciar sua representação de aprovação e veto.')]
    : [t('Topics', 'Tópicos'), t('Explore each community’s topics and voting rules.', 'Consulte os assuntos de cada comunidade e suas regras de votação.')];
  const options = isDem
    ? [['all', t('All', 'Todas')], ['root', t('Root democracies', 'Democracias raiz')], ['child', t('Sub-democracies', 'Subdemocracias')]]
    : isProp ? proposalOptions()
    : delegate ? [['all', t('All topics', 'Todos os tópicos')], ['other', t('Delegated', 'Delegadas')], ['self', t('Own account', 'Própria conta')], ['unset', t('No choice', 'Sem escolha')]]
    : [['all', t('All topics', 'Todos os tópicos')], ['active', t('Open proposals', 'Com propostas abertas')], ['child', t('Subtopics', 'Subtópicos')]];
  const selected = delegate && !ctx.account ? 'all' : filter;
  const term = normalize(query.trim());
  const matches = (...values: string[]) => values.some(v => normalize(v).includes(term));
  const communities = new Map(ctx.democracies.map(d => [d.address, title(d)]));
  const topics = new Map(ctx.topics.map(o => [o.democracy + o.id, title(o)]));
  const open = new Set(ctx.proposals.filter(p => p.settled === undefined).map(p => p.democracy + p.topic));
  const democracies = ctx.democracies.filter(d => matches(title(d), d.address) &&
    (selected === 'all' || (selected === 'root') === (d.parent === zeroAddress)));
  const proposals = ctx.proposals.filter(p => matches(title(p), p.approval, p.veto, p.democracy, p.topic,
    communities.get(p.democracy) ?? '', topics.get(p.democracy + p.topic) ?? '') &&
    (selected === 'all' || proposalPhase(p, ctx.currentBlock) === selected)).reverse();
  const subjects = ctx.topics.filter(o => {
    const delegates = [choices.get(o.approveDelegation), choices.get(o.vetoDelegation)];
    if (!matches(title(o), o.id, o.democracy, communities.get(o.democracy) ?? '', ...delegates.map(d => d ?? ''))) return false;
    if (selected === 'all') return true;
    if (!delegate) return selected === 'active' ? open.has(o.democracy + o.id) : o.id !== zeroHash;
    return delegates.some(d => d && (selected === 'unset' ? d === zeroAddress :
      d !== zeroAddress && !!ctx.account && (selected === 'self') === same(d, ctx.account)));
  });
  const count = isDem ? democracies.length : isProp ? proposals.length : subjects.length;
  const start = Math.min(offset, Math.max(0, Math.ceil(count / size) - 1) * size);
  const range = number(start + 1) + '–' + number(Math.min(start + size, count));
  const loading = ctx.loading || readingDelegations;
  const clearSearch = () => { setQuery(''); setOffset(0); search.current?.focus(); };
  const flip = (value: number) => { paging.current = true; setOffset(value); };
  useLayoutEffect(() => {
    if (!paging.current || !summary.current) return;
    paging.current = false;
    summary.current.focus({ preventScroll: true });
    summary.current.scrollIntoView({ block: 'start' });
  }, [offset, loading]);
  return <>
    <div className="breadcrumbs"><a href="#/overview">{t('Overview', 'Visão geral')}</a> / {name}
      {delegate && ctx.account && ' · ' + shorten(ctx.account)}</div>
    <Heading name={name} description={description}>
      {root && !delegate && <a className="button primary" href={path(root.address) + (isDem ? '/spawn' : '/new')}>
        <Plus size={16}/>{isDem ? t('Spawn sub-democracy', 'Criar subdemocracia') :
          isProp ? t('New proposal', 'Nova proposta') : t('New topic', 'Novo tópico')}
      </a>}
    </Heading>
    {delegate && !ctx.account && <div className="readonly"><Info size={17}/>
      <div>{t('Connect to see your current delegations. You can look up any account by topic.', 'Conecte-se para ver suas delegações. Você pode consultar qualquer conta por tópico.')}
        <WalletButton inline/></div></div>}
    <div className="filters">
      <label className="search"><Search size={17}/><input ref={search} type="search" value={query}
        aria-label={t('Search ', 'Buscar em ') + name.toLowerCase()}
        placeholder={t('Search by name or address…', 'Buscar por nome ou endereço…')}
        onChange={e => { setQuery(e.target.value); setOffset(0); }}/>
        {query && <button type="button" aria-label={t('Clear search', 'Limpar busca')} onClick={clearSearch}><X size={16}/></button>}
      </label>
      {(!delegate || ctx.account) && <Choices label={t('Filter results', 'Filtrar resultados')} options={options}
        value={selected} onChange={value => { setFilter(value); setOffset(0); }}/>}
    </div>
    {loading ? <Loading/> : <>
      <p className="result-count" role="status" ref={summary} tabIndex={-1}>
        {count > size && range + t(' of ', ' de ')}{number(count)} {count === 1 ? t('result', 'resultado') : t('results', 'resultados')}
        {block !== undefined && t(' · Block #', ' · Bloco #') + number(block)}</p>
      {delegate && [...choices.values()].includes(undefined) && <p className="notice" role="status">
        {t('Some delegation contracts could not be read. Filtered results may be incomplete.', 'Alguns contratos de delegação estão indisponíveis. Os resultados filtrados podem estar incompletos.')}
      </p>}
      {!count && (term || selected !== 'all') ? <Blank>
        <h2>{t('No results', 'Nenhum resultado')}{term && t(' for ', ' para ') + '“' + query.trim() + '”'}</h2>
        <p>{t('Try another search or remove the filters.', 'Tente outra busca ou remova os filtros.')}</p>
        <button className="primary" onClick={() => { setFilter('all'); clearSearch(); }}>{t('Clear filters', 'Limpar filtros')}</button>
      </Blank> : isDem ? <DemocracyRows expanded items={democracies.slice(start, start + size)}/> :
        isProp ? <ProposalRows expanded items={proposals.slice(start, start + size)}/> :
          <TopicRows expanded items={subjects.slice(start, start + size)} choices={delegate ? choices : undefined}/>}
      {count > size && <div className="pagination">
        <button disabled={!start} onClick={() => flip(start - size)}><ChevronLeft size={16}/>{t('Previous', 'Anterior')}</button>
        {range} / {number(count)}
        <button disabled={start + size >= count} onClick={() => flip(start + size)}>{t('Next', 'Próxima')}<ChevronRight size={16}/></button>
      </div>}
    </>}
  </>;
}
