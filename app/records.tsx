import type { ReactNode } from 'react';
import { ArrowRight, FileSearch, FolderSearch } from 'lucide-react';
import { zeroAddress, zeroHash } from 'viem';
import type { Address } from 'viem';
import { useGovernance } from './governance.tsx';
import { number, t } from './locale.ts';
import { outcomes, proposalPhase, same, shorten } from './model.ts';
import type { DemocracyItem, ProposalItem, TopicItem } from './model.ts';

export const path = (address: Address) => '#/democracy/' + address;
export const topicPath = (topic: TopicItem) => path(topic.democracy) + '/topic/' + topic.id;

// Only translate generated fallback titles. User-provided manifests are verbatim.
export function title(item: DemocracyItem | ProposalItem | TopicItem) {
  if (item.manifest) return item.title;
  if ('approval' in item) return t(item.title, 'Proposta ' + shorten(item.approval));
  if ('id' in item) return t(item.title, item.id === zeroHash ? 'Tópico raiz' : 'Tópico ' + shorten(item.id));
  return t(item.title, item.parent === zeroAddress ? 'Democracia raiz' : 'Democracia ' + shorten(item.address));
}
export function quorum(value: number) {
  return [
    t('Qualified majority', 'Maioria qualificada'),
    t('Absolute majority', 'Maioria absoluta'),
    t('Simple majority', 'Maioria simples'),
  ][value] ?? '—';
}
export function Heading({ name, description, children }: { name: string; description?: string; children?: ReactNode }) {
  return <header className="page-heading">
    <div><h1>{name}</h1>{description && <p>{description}</p>}</div>
    {children}
  </header>;
}
export function Blank({ children }: { children: ReactNode }) {
  return <div className="blank"><FileSearch size={36} strokeWidth={1.5}/>{children}</div>;
}
export function SectionTitle({ name, href }: { name: string; href?: string }) {
  return <div className="section-title">
    <h2>{name}</h2>{href && <a href={href}>{t('View all', 'Ver todas')} <ArrowRight size={15}/></a>}
  </div>;
}
export function Choices({ options, value, onChange, label }: {
  options: string[][]; value: string; onChange: (value: string) => void; label: string;
}) {
  return <div className="choices" role="group" aria-label={label}>
    {options.map(([key, text]) => <button key={key} type="button" aria-pressed={key === value}
      onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}
export function DemocracyRows({ items, expanded = false }: { items: DemocracyItem[]; expanded?: boolean }) {
  const { democracies, topics, proposals } = useGovernance();
  if (!items.length) return <Blank>{t('No communities in this view.', 'Nenhuma comunidade nesta seção.')}</Blank>;
  return <div className="ledger">{items.map(d => {
    const count = topics.filter(item => same(item.democracy, d.address)).length;
    const proposed = proposals.filter(item => same(item.democracy, d.address)).length;
    const parent = democracies.find(item => same(item.address, d.parent));
    const root = d.parent === zeroAddress;
    const kind = root ? t('Root democracy', 'Democracia raiz') : t('Sub-democracy', 'Subdemocracia');
    return <a key={d.address} href={path(d.address)} className="ledger-row">
      <div className="row-main">
        {expanded && <span className={root ? 'pill info' : 'pill success'}>{kind}</span>}
        <strong>{title(d)}</strong>
        {expanded && d.manifest?.description && <p>{d.manifest.description}</p>}
        <small>{root ? kind : t('Child of ', 'Subdemocracia de ') + (parent ? title(parent) : shorten(d.parent))}
          {' · '}{number(count)} {count === 1 ? t('topic', 'tópico') : t('topics', 'tópicos')}
          {' · '}{number(proposed)} {proposed === 1 ? t('proposal', 'proposta') : t('proposals', 'propostas')}
          {expanded && ' · ' + shorten(d.address)}</small>
      </div>
      <ArrowRight size={18}/>
    </a>;
  })}</div>;
}

export function Status({ item, block }: { item: ProposalItem; block?: bigint }) {
  if (item.settled !== undefined) {
    const text = t(outcomes[item.settled], ['Executada', 'Rejeitada', 'Vetada', 'Permissão revogada', 'Cancelada por atraso'][item.settled]);
    return <span className={item.settled === 0 ? 'pill success' : 'pill danger'}>{text ?? t('Closed', 'Finalizada')}</span>;
  }
  const phase = block === undefined ? 'open' : proposalPhase(item, block);
  const [kind, label] = {
    open: ['info', t('Open', 'Aberta')],
    scheduled: ['', t('Scheduled', 'Agendada')],
    voting: ['success', t('Voting', 'Em andamento')],
    counting: ['info', t('Tabulation', 'Em apuração')],
    settled: ['', t('Closed', 'Finalizada')],
  }[phase];
  return <span className={'pill ' + kind}>{label}</span>;
}
export function ProposalRows({ items, expanded = false }: { items: ProposalItem[]; expanded?: boolean }) {
  const { democracies, topics, currentBlock, proposals } = useGovernance();
  if (!items.length) return <div className="blank">
    <FolderSearch size={42} strokeWidth={1.5}/>
    <h3>{proposals.length ? t('No proposals in this view.', 'Nenhuma proposta nesta seção.') :
      t('No proposals on this network yet.', 'Nenhuma proposta registrada nesta rede.')}</h3>
    <p>{t('Choose a community or topic to submit a proposal.', 'Escolha uma comunidade ou tópico para criar uma proposta.')}</p>
    <a className="button primary" href="#/democracies">{t('Explore democracies', 'Explorar democracias')}<ArrowRight size={15}/></a>
  </div>;
  return <div className="ledger proposal-list">{items.map(item => {
    const community = democracies.find(d => same(item.democracy, d.address));
    const topic = topics.find(o => same(item.democracy, o.democracy) && same(item.topic, o.id));
    const schedule = item.schedule;
    return <a className="ledger-row" key={item.approval} href={path(item.democracy) + '/proposal/' + item.approval}>
      <div className="row-main">
        <strong>{title(item)}</strong>
        <small>{community && title(community)}{topic && ' · ' + title(topic)}</small>
        {expanded && schedule && <small>
          {t('Approval', 'Aprovação')} {number(schedule.approval.start)}–{number(schedule.approval.end)}
          {' · '}Veto {number(schedule.veto.start)}–{number(schedule.veto.end)}
        </small>}
      </div>
      <Status item={item} block={currentBlock}/>
    </a>;
  })}</div>;
}
export function Representative({ address, owner }: { address?: Address; owner?: Address }) {
  if (!owner) return t('Connect wallet to check', 'Conecte a carteira para consultar');
  if (!address) return t('Not available', 'Indisponível');
  if (address === zeroAddress) return t('No direct choice', 'Sem escolha direta');
  return same(address, owner) ? t('Own account', 'Própria conta') : <span title={address}>{shorten(address)}</span>;
}
export function TopicRows({ items, expanded = false, choices }: {
  items: TopicItem[]; expanded?: boolean; choices?: Map<Address, Address | undefined>;
}) {
  const { democracies, account, proposals } = useGovernance();
  if (!items.length) return <Blank>{t('No topics in this view.', 'Nenhum tópico nesta seção.')}</Blank>;
  return <div className={expanded && !choices ? 'topic-grid' : 'ledger'}>{items.map(item => {
    const d = democracies.find(o => same(item.democracy, o.address));
    const count = proposals.filter(o => same(item.democracy, o.democracy) && same(o.topic, item.id)).length;
    return <a className={choices ? 'ledger-row delegation-row' : 'ledger-row'} key={topicPath(item)}
      href={topicPath(item) + (choices ? '/delegate' : '')}>
      <div className="row-main">
        {expanded && d && <span className="pill info">{title(d)}</span>}
        <strong>{title(item)}</strong>
        {!choices && <>
          {item.manifest?.description && <p>{item.manifest.description}</p>}
          <small>{quorum(item.quorum)} · {t('Stake', 'Garantia')} {number(item.stake)} {t('base units', 'unidades mínimas')}
            {' · '}{number(count)} {count === 1 ? t('proposal', 'proposta') : t('proposals', 'propostas')}</small>
        </>}
      </div>
      {choices && <>
        {account && <div className="representatives">
          <span className="pill info">{t('Approval', 'Aprovação')} · <Representative address={choices.get(item.approveDelegation)} owner={account}/></span>
          <span className="pill">Veto · <Representative address={choices.get(item.vetoDelegation)} owner={account}/></span>
        </div>}
        <span className="button">{t('Manage delegation', 'Gerenciar delegação')}</span>
      </>}
      {!choices && <ArrowRight size={17}/>}
    </a>;
  })}</div>;
}

export function proposalOptions() {
  return [['all', t('All', 'Todas')], ['scheduled', t('Scheduled', 'Agendadas')], ['voting', t('Voting', 'Em andamento')],
    ['counting', t('Tabulation', 'Em apuração')], ['settled', t('Closed', 'Finalizadas')]];
}
