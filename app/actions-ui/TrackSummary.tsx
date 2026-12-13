import { BarChart3, CalendarDays, Check, Database, TriangleAlert, UsersRound } from 'lucide-react';
import { number, t } from '../locale.ts';
import { Representative } from '../records.tsx';
import { useEffect, useRef, useState } from 'react';
import { formatUnits, parseAbi, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import { explain } from './common.tsx';
import { tokenAbi, track, unsupportedRead } from './contracts.ts';
import { readERC20Source, storageWeightAbi } from './erc20Proof.ts';
import type { ViewPolicy } from './viewWeight.ts';
import { cachedWeight } from './proofSnapshot.ts';
import { packedAbi } from './packedInbox.ts';
import { Phase, optimisticStatus, readOptimisticPolicy, readOptimisticState, type OptimisticPolicy, type OptimisticState } from './optimistic.ts';

import { readPrivateImage, readPrivateTrack } from './privateInbox.ts';

const progressAbi = parseAbi([
  'function enrollmentRequired() view returns (bool)', 'function tallyProven() view returns (bool)', 'function batchCount() view returns (uint256)',
  'function processedBatches() view returns (uint256)', 'function coveredWeight() view returns (uint256)', 'function unrepresented() view returns (uint256)',
  'function countedHolders() view returns (uint256)', 'function enrolledCount() view returns (uint256)'
]);
type Rules = { address: Address; privateImage?: Hex; start: bigint; end: bigint; revealEnd: bigint; delegation: Address; token: Address; asset?: Address; weth?: boolean; view?: ViewPolicy; enrollment?: boolean; proofEnabled?: boolean; optimisticPolicy?: OptimisticPolicy; decimals: number; unit: string; quorum: number };
type State = { account?: Address; privateTrack?: Awaited<ReturnType<typeof readPrivateTrack>>; observedAt: bigint; last: bigint; result: number; approves: bigint; rejects: bigint; conflicts: bigint; total?: bigint; effective?: string; progress?: Awaited<ReturnType<typeof tallyProgress>>; optimistic?: OptimisticState };
export type TrackState = Rules & State;
export function acceptsVoteAt(state: Pick<Rules, 'start' | 'end'>, inclusionBlock: bigint) {
  return inclusionBlock >= state.start && inclusionBlock <= state.end;
}
export function needsSupply(state: TrackState) {
  // Only a snapshot that includes the last tabulation block can rule out a late approval.
  if (state.enrollment === undefined && state.observedAt >= state.last && state.approves === 0n) return false;
  return state.quorum !== 2 || state.enrollment === false;
}
async function tallyProgress(client: PublicClient, address: Address, blockNumber: bigint, enrollment: boolean) {
  const query = { address, abi: progressAbi, blockNumber };
  const [proven, batches, replayed, covered, unrepresented, counted, enrolled] = await Promise.all([
    client.readContract({ ...query, functionName: 'tallyProven' }), client.readContract({ ...query, functionName: 'batchCount' }),
    client.readContract({ ...query, functionName: 'processedBatches' }), client.readContract({ ...query, functionName: 'coveredWeight' }),
    client.readContract({ ...query, functionName: 'unrepresented' }), client.readContract({ ...query, functionName: 'countedHolders' }),
    enrollment ? client.readContract({ ...query, functionName: 'enrolledCount' }) : undefined
  ]);
  return { proven, batches, replayed, covered, unrepresented, counted, enrolled };
}
export function completeRecount(state: TrackState) {
  const p = state.progress;
  if (!p) return false;
  const covered = state.enrollment ? p.counted === p.enrolled : p.covered === state.total;
  return p.replayed === p.batches && covered;
}
export function canFinalizeAt(state: TrackState, inclusionBlock: bigint) {
  if (state.result !== 0 || inclusionBlock <= state.last || state.observedAt < state.last) return false;
  if (needsSupply(state) && state.total === undefined) return false;
  if (state.privateTrack) return state.privateTrack.proven;
  if (!state.progress || state.progress.proven || completeRecount(state)) return true;
  const o = state.optimistic, policy = state.optimisticPolicy;
  return !!policy && o?.phase === Phase.Asserted && !!o.claim && state.observedAt >= o.claim.reviewEnd &&
    inclusionBlock > o.claim.reviewEnd && inclusionBlock < policy.recoveryBlock;
}
async function readRules(client: PublicClient, address: Address, blockNumber: bigint): Promise<Rules> {
  const query = { address, abi: track, blockNumber };
  const [start, end, revealEnd, delegation, token, quorum, enrollment, privateImage] = await Promise.all([
    client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'voteBlockEnd' }),
    client.readContract({ ...query, functionName: 'signedRevealBlockEnd' }).catch(error => {
      unsupportedRead(error);
      return client.readContract({ ...query, functionName: 'tabulationBlockEnd' });
    }),
    client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'token' }), client.readContract({ ...query, functionName: 'quorum' }),
    client.readContract({ ...query, abi: progressAbi, functionName: 'enrollmentRequired' }).catch(unsupportedRead),
    readPrivateImage(client, address, blockNumber)
  ]);
  const [layout, imageId] = await Promise.all([
    readERC20Source(client, token, blockNumber).catch(unsupportedRead),
    enrollment === undefined ? zeroHash : client.readContract({ ...query, abi: packedAbi, functionName: 'imageId' })
  ]);
  const metadata = { address: layout?.asset ?? token, abi: tokenAbi, blockNumber };
  const metadataReads = Promise.allSettled([
    client.readContract({ ...metadata, functionName: 'decimals' }),
    client.readContract({ ...metadata, functionName: 'symbol' })
  ]);
  const [[decimals, symbol], optimisticPolicy] = await Promise.all([metadataReads, !privateImage && imageId !== zeroHash ? readOptimisticPolicy(client, address, blockNumber) : undefined]);
  const hasDecimals = decimals.status === 'fulfilled';
  if (privateImage && enrollment === undefined) throw Error(t('Unable to read the private electorate policy.', 'Não foi possível consultar as regras do eleitorado privado.'));
  return { address, privateImage, start, end, revealEnd, delegation, token, optimisticPolicy, proofEnabled: imageId !== zeroHash, asset: layout?.asset, view: layout && 'verifier' in layout ? layout : undefined,
    weth: !!layout && 'totalSupplySlot' in layout && layout.totalSupplySlot === undefined, enrollment, quorum, decimals: hasDecimals ? decimals.value : 0,
    unit: hasDecimals ? (symbol.status === 'fulfilled' ? symbol.value : 'tokens') : '' };
}
export function useTrackState(address: Address) {
  const { account, addresses, client, currentBlock, currentBlockHash } = useGovernance();
  const anchor = useRef<{ client: PublicClient; address: Address; height: bigint; hash: Hex; rules: Rules } | undefined>(undefined);
  const [state, setState] = useState<TrackState>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setState(undefined); setError(''); }, [address, client]);
  useEffect(() => {
    if (currentBlockHash === zeroHash) return;
    let active = true;
    const query = { address, abi: track, blockNumber: currentBlock };
    async function load() {
      const previous = anchor.current;
      const canonical = previous && previous.client === client && previous.address === address && previous.height <= currentBlock &&
        (previous.height === currentBlock ? currentBlockHash : (await client.getBlock({ blockNumber: previous.height })).hash) === previous.hash;
      const r = canonical ? previous.rules : await readRules(client, address, currentBlock);
      const readSupply = () => client.readContract({ address: r.token, abi: storageWeightAbi, functionName: 'totalSupplyAt', args: [r.end], blockNumber: currentBlock });
      const progressRead = !r.privateImage && r.enrollment !== undefined ? tallyProgress(client, address, currentBlock, r.enrollment) : Promise.resolve(undefined);
      const [last, result, approves, rejects, conflicts, total, effective, progress, privateTrack, optimistic] = await Promise.all([
        client.readContract({ ...query, functionName: 'tabulationBlockEnd' }),
        client.readContract({ ...query, functionName: 'result' }), client.readContract({ ...query, functionName: 'results', args: [2] }),
        client.readContract({ ...query, functionName: 'results', args: [1] }), client.readContract({ ...query, functionName: 'results', args: [3] }),
        currentBlock >= r.end && r.token.toLowerCase() !== addresses.NativeETHWeight?.toLowerCase()
          ? (r.asset ? cachedWeight(readSupply) : readSupply().catch(error => { if (r.quorum !== 2) throw error; return undefined; })) : undefined,
        !r.privateImage && account && currentBlock >= r.end ? (async () => {
          const p = await progressRead;
          if (p && p.replayed !== p.batches) return undefined;
          const choice = await client.readContract({ ...query, functionName: 'voteMap', args: [account] });
          if (choice) return account;
          try { return await client.readContract({ ...query, functionName: 'delegateOf', args: [account] }); }
          catch (e) { return String(e).includes('No delegate voted') ? 'none' : 'unavailable'; }
        })() : undefined,
        progressRead, r.privateImage ? readPrivateTrack(client, address, currentBlock) : undefined,
        r.optimisticPolicy ? readOptimisticState(client, address, currentBlock, r.optimisticPolicy, account) : undefined
      ]);
      if ((await client.getBlock({ blockNumber: currentBlock })).hash !== currentBlockHash) throw Error(t('Chain reorganized during the track lookup.', 'A rede foi reorganizada durante a consulta da votação.'));
      if (active) {
        if (!canonical) anchor.current = { client, address, rules: r, height: currentBlock, hash: currentBlockHash };
        setState({ ...r, account, privateTrack, observedAt: currentBlock, last, result, approves, rejects, conflicts, total, effective, progress, optimistic }); setError('');
      }
    }
    let timer: number | undefined;
    void load().catch(e => {
      if (!active) return;
      setError(explain(e));
      timer = window.setTimeout(() => setAttempt(n => n + 1), 4000);
    });
    return () => { active = false; window.clearTimeout(timer); };
  }, [address, account, addresses.NativeETHWeight, client, currentBlock, currentBlockHash, attempt]);
  // Keep the cached reads language independent, including fallbacks.
  const current = state?.address === address && anchor.current?.client === client ? {
    ...state, unit: state.unit || t('base units', 'unidades mínimas'),
    effective: state.account !== account ? undefined :
      state.effective === 'none' ? t('No delegate has voted', 'Nenhum representante votou') :
      state.effective === 'unavailable' ? t('Lookup unavailable', 'Consulta indisponível') : state.effective,
  } : undefined;
  const waitingForWallet = current?.optimistic && current.account !== account;
  const unavailable = error || waitingForWallet;
  return { state: unavailable ? undefined : current, previous: unavailable ? current : undefined,
    error, retry: () => setAttempt(n => n + 1) };
}
function trackPhase(state: TrackState, block: bigint) {
  if (state.result) return state.result === 2 ? ['approved', t('Approved', 'Aprovada')] : ['rejected', t('Rejected', 'Rejeitada')];
  if (block < state.start) return ['pending', acceptsVoteAt(state, block + 1n)
    ? t('Scheduled · Submit now for the opening block', 'Agendada · Envie agora para o bloco de abertura')
    : t('Scheduled', 'Agendada')];
  if (block === state.end) return ['active', t('Voting · Voting submissions closed', 'Votação · Envios encerrados')];
  if (block < state.end) return ['active', t('Voting', 'Em andamento')];
  if (block < state.last) return ['counting', t('Tabulation', 'Em apuração')];
  return canFinalizeAt(state, block + 1n) ? ['ready', t('Ready to finalize', 'Pronta para finalizar')] : ['pending', t('Tally pending', 'Apuração pendente')];
}

function VoteDistribution({ state }: { state: TrackState }) {
  if (state.privateTrack && !state.privateTrack.proven) return null;
  const weights = [
    { label: t('In favor', 'A favor'), weight: state.approves, className: 'favor' },
    { label: t('Against', 'Contra'), weight: state.rejects, className: 'against' },
    { label: t('Conflicting ballots', 'Em conflito'), weight: state.conflicts, className: 'conflict' },
  ];
  const unrepresented = state.privateTrack?.unrepresented ?? state.progress?.unrepresented;
  if (unrepresented !== undefined) weights.push({ label: t('Unrepresented', 'Sem representação'), weight: unrepresented, className: 'unrepresented' });
  const total = weights.reduce((sum, group) => sum + group.weight, 0n);
  if (!total) return <p className="empty-weights">{t('No voting weight counted.', 'Nenhum peso de voto contabilizado.')}</p>;
  const groups = weights.map(group => ({ ...group, percentage: Number(10000n * group.weight / total) / 100 }));
  return <div className="vote-distribution">
    <p>{state.optimistic?.phase === Phase.Accepted ? t('Weights accepted after review', 'Pesos aceitos após o prazo de contestação')
      : state.result ? t('Final counted weights', 'Pesos finais apurados') : t('Weights counted so far', 'Pesos apurados até agora')}</p>
    <div className="vote-bar" aria-hidden="true">
      {groups.map(g => <span key={g.className} className={g.className} style={{ width: g.percentage + '%' }}>
        {g.percentage >= 20 && number(g.percentage) + '%'}
      </span>)}
    </div>
    <ul>{groups.map(g => <li key={g.className}>
      <i className={g.className} aria-hidden="true"/>{g.label} · {formatUnits(g.weight, state.decimals)} {state.unit} ({g.weight > 0n && g.percentage === 0 ? '<' + number(.01) : number(g.percentage)}%)
    </li>)}</ul>
  </div>;
}

type TrackProps = {
  name: string; address: Address; state?: TrackState; error: string; retry: () => void;
  selected: boolean; disabled: boolean; onSelect: () => void; showVetoHint?: boolean; choices: Map<Address, Address | undefined>;
};

export function TrackSummary({ name, address, state, error, retry, selected, disabled, onSelect, showVetoHint, choices }: TrackProps) {
  const { account, currentBlock } = useGovernance();
  if (!state) return <article className="panel track"><h3>{name}</h3><p role="status">{error || t('Loading track…', 'Carregando votação…')}</p>
    {error && <button type="button" onClick={retry}>{t('Retry track lookup', 'Consultar votação novamente')}</button>}
  </article>;
  const p = state.progress;
  const acceptedClaim = state.optimistic?.phase === Phase.Accepted;
  const privateTrack = state.privateTrack;
  const amount = (n: bigint) => formatUnits(n, state.decimals) + ' ' + state.unit;
  const [phase, label] = trackPhase(state, currentBlock);
  const enrolled = privateTrack?.enrolled ?? p?.enrolled ?? 0n;
  return <article className="panel track" data-selected={selected}>
    <div className="track-head">
      <h3>{name}</h3>
      <button type="button" className="track-pick" aria-pressed={selected} disabled={disabled} onClick={onSelect}
        aria-label={t('Select ', 'Selecionar ') + name}>
        {selected && <Check size={15} aria-hidden="true"/>}{t('Select', 'Selecionar')}
      </button>
    </div>
    <span className={'phase ' + phase}>{label}</span>
    <div className="track-schedule">
      <p><CalendarDays size={15}/>{t('Voting blocks', 'Blocos de votação')} {number(state.start)} – {number(state.end)}</p>
      <p>{p || privateTrack
        ? t(`Earliest finalization · Block ${state.last + 1n}, once the tally is complete`, `Finalização a partir do bloco ${state.last + 1n}, após a apuração`)
        : t(`Tabulation blocks ${state.end + 1n} – ${state.last}`, `Blocos de apuração ${state.end + 1n} – ${state.last}`)}</p>
      {state.last > state.revealEnd && !p && !privateTrack && <p>
        {t('Last signed reveal', 'Última revelação de cédula assinada')} · {t('Block', 'Bloco')} {number(state.revealEnd)}
      </p>}
      {phase === 'counting' && <div className="voting-clock">
        <progress aria-label={t('Tabulation period elapsed', 'Período de apuração transcorrido')} max="10000"
          value={Number((currentBlock - state.end) * 10000n / (state.last - state.end))}/>
        <small>{number(currentBlock - state.end)} / {number(state.last - state.end)} {t('blocks', 'blocos')}</small>
      </div>}
      {phase === 'active' && <div className="voting-clock">
        <progress aria-label={t('Voting period elapsed', 'Período de votação transcorrido')} max="10000"
          value={Number((currentBlock - state.start + 1n) * 10000n / (state.end - state.start + 1n))}/>
        <small>{t(`${state.end - currentBlock} blocks left`, `Blocos restantes · ${state.end - currentBlock}`)}</small>
      </div>}
    </div>
    <dl className="track-facts">
      <div><dt><BarChart3 size={14}/>{t('Quorum', 'Quórum')}</dt>
        <dd>{[t('Over 60% of supply', 'Mais de 60% da oferta'), t('Over 50% of supply', 'Mais de 50% da oferta'), t('Simple majority', 'Maioria simples')][state.quorum]}</dd></div>
      <div><dt><Database size={14}/>{t('Voting unit', 'Unidade de voto')}</dt><dd>{state.unit}</dd></div>
      <div><dt><UsersRound size={14}/>{t('Ballot', 'Voto')}</dt><dd>{privateTrack ? t('Private', 'Privado') : t('Public', 'Público')}</dd></div>
    </dl>
    {account && currentBlock < state.end && <p className="current-delegation">
      {t('Current delegation', 'Delegação atual')} · <Representative address={choices.get(state.delegation)} owner={account}/>
    </p>}
    {(currentBlock >= state.end || state.result !== 0) && <VoteDistribution state={state}/>}
    {showVetoHint && !state.result && <p className="veto-hint"><TriangleAlert size={15}/>{t('Approving the veto prevents execution.', 'Aprovar o veto impede a execução da proposta.')}</p>}
    <dl className="track-data">
      {privateTrack && <>
        <dt>{t('Private tally', 'Apuração privada')}</dt><dd>{privateTrack.proven ? t('Validity proof accepted', 'Prova aceita') : t('Awaiting private tally proof', 'Aguardando prova de apuração privada')}</dd>
        <dt>{t('Encrypted commands', 'Comandos cifrados')}</dt><dd>{String(privateTrack.count)}</dd>
        {privateTrack.proven && <><dt>{t('Eligible weight', 'Peso elegível')}</dt><dd>{amount(privateTrack.eligible)}</dd>
          <dt>{t('Unrepresented weight', 'Peso sem representação')}</dt><dd>{amount(privateTrack.unrepresented)}</dd></>}
      </>}
      {(p || privateTrack) && <><dt>{t('Electorate', 'Eleitorado')}</dt>
        <dd>{state.enrollment ? t(`${enrolled} enrolled holder${enrolled === 1n ? '' : 's'}`, `Titulares inscritos · ${enrolled}`) : t('Complete token electorate', 'Todos os titulares do token')}</dd></>}
      {p && <>
        {state.optimistic && state.optimisticPolicy && <><dt>{t('Tally status', 'Estado da apuração')}</dt>
          <dd>{optimisticStatus(state.optimistic, state.optimisticPolicy, currentBlock, state.end)}</dd></>}
        {p.proven && !state.optimistic && <><dt>{t('Tally verification', 'Verificação da apuração')}</dt><dd>{t('Validity proof accepted', 'Prova aceita')}</dd></>}
        {!p.proven && !acceptedClaim && <><dt>{t('Batches processed', 'Lotes processados')}</dt><dd>{String(p.replayed)} / {String(p.batches)}</dd>
            <dt>{t('Holders counted', 'Titulares apurados')}</dt><dd>{String(p.counted)}</dd></>}
        <dt>{acceptedClaim ? t('Asserted eligible weight', 'Peso elegível declarado') : t('Counted weight', 'Peso apurado')}</dt><dd>{amount(p.covered)}</dd>
        <dt>{acceptedClaim ? t('Asserted unrepresented weight', 'Peso declarado sem representação') : t('Unrepresented weight counted', 'Peso apurado sem representação')}</dt><dd>{amount(p.unrepresented)}</dd>
      </>}
      {(state.total !== undefined || needsSupply(state)) && <><dt>{state.weth ? t('Reported WETH9 supply', 'Oferta declarada de WETH9') : t('Voting supply', 'Oferta para votação')} {t('at block', 'no bloco')} {String(state.end)}</dt>
        <dd>{state.total === undefined ? t('Snapshot pending', 'Referência pendente') : amount(state.total)}</dd></>}
      {state.effective && <><dt>{t('Your effective voter', 'Quem votou por você')}</dt><dd>{state.effective}</dd></>}
      <dt>{t('Track address', 'Endereço da votação')}</dt><dd><code>{address}</code></dd>
    </dl>
    <details className="track-details">
      <summary>{t('Weight and delegation contracts', 'Contratos de peso e delegação')}</summary>
      <dl className="track-data">
        {state.asset && <><dt>{t('ERC-20 voting asset', 'Ativo de voto ERC-20')}</dt><dd><code>{state.asset}</code></dd></>}
        {state.view && <><dt>{t('ERC-20 view verifier', 'Verificador ERC-20')}</dt><dd><code>{state.view.verifier}</code></dd>
          <dt>{t('ERC-20 view program', 'Programa ERC-20')}</dt><dd><code>{state.view.imageId}</code></dd></>}
        <dt>{t('Voting weight source', 'Fonte de peso')}</dt><dd><code>{state.token}</code></dd>
        <dt>{t('Delegation contract', 'Contrato de delegação')}</dt><dd><code>{state.delegation}</code></dd>
      </dl>
    </details>
  </article>;
}
