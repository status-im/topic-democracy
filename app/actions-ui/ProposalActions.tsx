import { t } from '../locale.ts';
import { Check, CheckCircle2, Info, X } from 'lucide-react';
import './voting.css';
import { Activity, useEffect, useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import { same } from '../model.ts';
import { useDelegations } from './useDelegations.ts';
import type { DemocracyItem, ProposalItem } from '../model.ts';
import { address, PendingActions, useAction, WalletPrompt } from './common.tsx';
import { governance, track, unsupportedRead } from './contracts.ts';
import { PrivateBallots } from './PrivateBallots.tsx';
import { BallotExchange } from './BallotExchange.tsx';
import { acceptsVoteAt, canFinalizeAt, completeRecount, needsSupply, TrackSummary, useTrackState } from './TrackSummary.tsx';
import type { TrackState } from './TrackSummary.tsx';
import { proveNativeBalance } from './nativeEthProof.ts';
import { proveERC20Weight } from './erc20Proof.ts';
import { ViewWeightReceipt } from './ViewWeightReceipt.tsx';
import { pinWeightBlock } from './proofSnapshot.ts';
import { OptimisticTally } from './OptimisticTally.tsx';
import { isTallyOpen } from './optimistic.ts';

type ActionProps = { democracy: DemocracyItem; proposal: ProposalItem; verified: boolean };
export function ProposalActions(props: ActionProps) {
  const { client, currentBlock, refresh } = useGovernance();
  const [role, setRole] = useState<'approval' | 'veto'>('approval');
  const [pending, setPending] = useState(0);
  // A one-block veto can open or reopen between directory scans. The usual
  // block-number watcher skips decreasing heights after a short reorg.
  useEffect(() => {
    if (props.proposal.settled !== undefined) return;
    let live = true;
    async function checkHeight() {
      try {
        const head = await client.getBlockNumber({ cacheTime: 0 });
        if (live && head !== currentBlock) refresh();
      } catch {
        // The normal directory scan reports network errors and checks the canonical hash.
      }
      if (live) timer = window.setTimeout(checkHeight, 500);
    }
    let timer = window.setTimeout(checkHeight, 500);
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, currentBlock, refresh, props.proposal.settled]);
  const approval = useTrackState(props.proposal.approval);
  const veto = useTrackState(props.proposal.veto);
  const selected = role === 'approval' ? approval : veto;
  const other = role === 'approval' ? veto : approval;
  const { topics } = useGovernance();
  const topic = topics.find(item => same(item.democracy, props.democracy.address) && same(item.id, props.proposal.topic));
  const { choices } = useDelegations(topic && props.proposal.settled === undefined ? [topic] : []);
  const approvalLabel = t('Approval', 'Aprovação');
  const settled = props.proposal.settled;
  return <section className="action-panel voting">
    {settled !== undefined && <Settlement outcome={settled}/>}
    <div className="voting-header">
      <h2>{t('Proposal tracks', 'Votações da proposta')}</h2>
      <span>{t('Block', 'Bloco')} #{String(currentBlock)}</span>
    </div>
    <button className="jump-to-ballot primary" type="button" onClick={() => {
      const actions = document.getElementById('ballot-actions');
      actions?.focus({ preventScroll: true });
      actions?.scrollIntoView({ block: 'start' });
    }}>{settled !== undefined ? t('Review ballots', 'Consultar cédulas') :
      role === 'approval' ? t('Approval actions', 'Ações de aprovação') : t('Veto actions', 'Ações de veto')}</button>
    <div className="tracks track-comparison">
      <TrackSummary choices={choices} name={approvalLabel} address={props.proposal.approval} {...approval}
        disabled={pending > 0} selected={role === 'approval'} onSelect={() => setRole('approval')}/>
      <TrackSummary choices={choices} name="Veto" address={props.proposal.veto} {...veto} showVetoHint={settled === undefined}
        disabled={pending > 0} selected={role === 'veto'} onSelect={() => setRole('veto')}/>
    </div>
    <div className="voting-header" id="ballot-actions" tabIndex={-1}>
      <h2>{settled !== undefined ? t('Ballot records', 'Registro dos votos')
        : selected.state && currentBlock >= selected.state.end ? t('Tabulation and outcome', 'Apuração e resultado')
        : t('Participate', 'Participar')} · {role === 'approval' ? approvalLabel : 'Veto'}</h2>
      <label>{t('Ballot track', 'Etapa da votação')}
        <select disabled={pending > 0} value={role} onChange={e => setRole(e.target.value === 'approval' ? 'approval' : 'veto')}>
          <option value="approval">{approvalLabel}</option><option value="veto">Veto</option>
        </select>
      </label>
    </div>
    {role === 'veto' && settled === undefined && <p className="veto-hint"><Info size={16}/>{t('An approval on this track supports vetoing the proposal.', 'Votar a favor nesta etapa significa vetar a proposta.')}</p>}
    {/* Hide stale controls without losing a pending action or an imported ballot. */}
    <PendingActions.Provider value={setPending}>
      <Activity mode={selected.error || (!selected.state && selected.previous) ? 'hidden' : 'visible'}>
        <TrackActions key={props.proposal[role]} {...props} selected={props.proposal[role]}
          window={selected.state ?? selected.previous} otherResult={other.state?.result} />
      </Activity>
    </PendingActions.Provider>
    {props.proposal.settled === undefined && (approval.state?.result === 0 || veto.state?.result === 0) &&
      <UnfinishedRecovery key={'recovery-' + props.proposal.approval} {...props} />}
  </section>;
}

function Settlement({ outcome }: { outcome: number }) {
  const descriptions = [
    t('Both tracks are final. The proposed action executed successfully.', 'Votações finalizadas. A ação proposta foi executada com sucesso.'),
    t('Approval failed. The proposed action was not executed.', 'A proposta foi rejeitada. A ação não foi executada.'),
    t('The veto passed and blocked execution.', 'O veto foi aprovado e impediu a execução.'),
    t('Permission was revoked before execution.', 'A permissão foi revogada antes da execução.'),
    t('The proposal was cancelled because at least one track had not been finalized.', 'A proposta foi cancelada porque faltava finalizar pelo menos uma votação.'),
  ];
  const Icon = outcome === 0 ? CheckCircle2 : Info;
  return <div className={outcome === 0 ? 'vote-success' : 'vote-info'}><Icon size={19}/>{descriptions[outcome]}</div>;
}

function UnfinishedRecovery({ democracy, proposal, verified }: ActionProps) {
  const { account, client, currentBlock, currentBlockHash, transact } = useGovernance();
  const [earliest, setEarliest] = useState<bigint | 'unavailable'>();
  const [attempt, retry] = useState(0);
  const task = useAction();
  useEffect(() => {
    let active = true;
    client.readContract({ address: democracy.address, abi: governance, functionName: 'unfinishedCancellationBlock', args: [proposal.approval], blockNumber: currentBlock })
      .catch(unsupportedRead)
      .then(value => { if (active) setEarliest(value ?? 0n); }, () => { if (active) setEarliest('unavailable'); });
    return () => { active = false; };
  }, [client, democracy.address, proposal.approval, currentBlock, currentBlockHash, attempt]);
  if (earliest === 'unavailable') return <fieldset className="recovery"><legend>{t('Pending finalization', 'Finalização pendente')}</legend>
    <p role="status">{t('The first cancellation block could not be read.', 'Não foi possível consultar o primeiro bloco em que o cancelamento é permitido.')}</p>
    <button type="button" onClick={() => retry(n => n + 1)}>{t('Retry cancellation lookup', 'Consultar prazo novamente')}</button>
  </fieldset>;
  if (!earliest) return null;
  return <fieldset className="recovery"><legend>{t('Pending finalization', 'Finalização pendente')}</legend>
    <p>{t(`From block ${earliest}, anyone can cancel the proposal if at least one track has not been finalized, even if counting is complete. Cancellation refunds the original bond to the proposer.`, `A partir do bloco ${earliest}, qualquer pessoa pode cancelar a proposta se ainda faltar finalizar pelo menos uma votação, mesmo com a apuração completa. O cancelamento devolve a garantia ao proponente.`)}</p>
    <button type="button" disabled={!verified || !account || task.busy || currentBlock + 1n < earliest} onClick={() => void task.run(async () => {
      await transact({ address: democracy.address, abi: governance, functionName: 'cancelUnfinishedProposal', args: [proposal.approval], blockTag: 'pending' });
      return t('Proposal cancelled.', 'Proposta cancelada.');
    })}>{t('Cancel unfinished proposal', 'Cancelar proposta não finalizada')}</button>{task.notice}
  </fieldset>;
}
function TrackActions({ democracy, proposal, verified, selected, window, otherResult }: ActionProps & { selected: Address; window?: TrackState; otherResult?: number }) {
  const { account, addresses, client, currentBlock, transact, privateFormRevision } = useGovernance();
  const [holder, setHolder] = useState('');
  const packed = window?.enrollment === undefined ? undefined : { enrollmentRequired: window.enrollment, proofEnabled: !!window.proofEnabled };
  const task = useAction({ resultScope: account });
  const [noticeArea, setNoticeArea] = useState<'vote' | 'tally' | 'outcome'>('vote');
  function act(area: typeof noticeArea, action: () => Promise<string | void>) {
    setNoticeArea(area);
    void task.run(action);
  }
  const nextBlock = currentBlock + 1n;
  const voting = !!window && acceptsVoteAt(window, nextBlock);
  const tabulating = !!window && nextBlock > window.end && nextBlock <= window.last;
  const revealing = tabulating && nextBlock <= window.revealEnd;
  const locked = !verified || proposal.settled !== undefined || !account || task.busy;
  const canProve = !!window && window.result === 0 && currentBlock > window.end && (!!packed || tabulating);
  const supplyRequired = !!window && needsSupply(window);
  async function send(functionName: string, args: readonly unknown[], message: string) {
    if (!verified || proposal.settled !== undefined) throw Error(t('Verified pending proposal required.', 'É necessário verificar a proposta pendente.'));
    await transact({ address: selected, abi: track, functionName, args, blockTag: 'pending' });
    return message;
  }
  const source = () => address(holder.trim() || account || '', t('token holder', 'do titular do token'), true);
  const nativeETH = !!window && window.token.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  async function resolve() {
    const who = source();
    const voted = await client.readContract({ address: selected, abi: track, functionName: 'voteMap', args: [who] });
    if (voted !== 0) return t(`Voting address ${who} recorded its own ballot.`, `A conta ${who} registrou o próprio voto.`);
    const voter = await client.readContract({ address: selected, abi: track, functionName: 'delegateOf', args: [who] });
    return t(`Effective voter at snapshot block ${window?.end} is ${voter}.`, `Quem votou no bloco de referência ${window?.end} foi ${voter}.`);
  }
  async function settle() {
    if (!verified || proposal.settled !== undefined) throw Error(t('Verified pending proposal required.', 'É necessário verificar a proposta pendente.'));
    await transact({ address: democracy.address, abi: governance, functionName: 'executeProposal', args: [proposal.approval] });
    return t('Proposal settled.', 'Proposta concluída.');
  }
  if (!window) return <p role="status">{t('Reading the track’s ballot policy…', 'Consultando as regras da votação…')}</p>;
  const done = proposal.settled !== undefined;
  const holderRequired = window.enrollment && !done && voting;
  const ready = !!window.result && !!otherResult;
  const finalizeHint = !window.result && nextBlock <= window.last && !canFinalizeAt(window, nextBlock)
    ? t(`Finalization starts at block ${window.last + 1n} after tabulation.`, `Finalize após a apuração, a partir do bloco ${window.last + 1n}.`)
    : !window.result && !canFinalizeAt(window, nextBlock)
      ? t('Finish counting and provide the required proofs first.', 'Termine a apuração e registre as provas necessárias antes de finalizar.')
      : window.result && !otherResult
        ? t('Finalize the other track to settle the proposal.', 'Finalize a outra votação para concluir a proposta.')
        : undefined;
  return <>{!account && !done && <div className="vote-info"><Info size={18}/>
    {t('Connect a wallet to sign or send transactions.', 'Conecte uma carteira para assinar ou enviar transações.')}<WalletPrompt/></div>}
    {!verified && <p>{t('Signing requires verified proposal metadata and matching on-chain calldata.', 'Para assinar, verifique os dados da proposta e a correspondência da chamada na rede.')}</p>}
    {window.privateImage && window.privateTrack ? <PrivateBallots key={privateFormRevision} state={window} data={window.privateTrack} admissionImageId={window.privateImage} verified={verified} settled={proposal.settled !== undefined} /> : <>
    <div className="ballot-grid">
      <div className="direct-vote">
        <h3>{t('Vote directly on-chain', 'Voto direto na rede')}</h3>
        <p>{done ? t('This proposal has closed.', 'Esta proposta foi encerrada.')
          : voting ? t('Confirm the vote and the network fee in your wallet.', 'Confirme o voto e a taxa de rede na sua carteira.')
          : nextBlock < window.start ? t(`Voting opens at block ${window.start}.`, `A votação começa no bloco ${window.start}.`)
          : t(`Voting closed at block ${window.end}.`, `A votação encerrou no bloco ${window.end}.`)}</p>
        {holderRequired && <p className="vote-info">{t('To count your own balance, enroll the holder under Portable signed ballots before voting closes.', 'Para contar seu saldo, inscreva o titular em Cédulas assinadas e lotes antes de encerrar a votação.')}</p>}
        <div className="button-row">
          <button type="button" className="vote-yes" disabled={locked || !voting} onClick={() => act('vote', () => send('voteDirect', [2], t('Approval vote recorded.', 'Voto a favor registrado.')))}><Check size={16} aria-hidden="true"/>{t('Vote approve', 'Votar a favor')}</button>
          <button type="button" className="vote-no" disabled={locked || !voting} onClick={() => act('vote', () => send('voteDirect', [1], t('Rejection vote recorded.', 'Voto contra registrado.')))}><X size={16} aria-hidden="true"/>{t('Vote reject', 'Votar contra')}</button>
        </div>
        {noticeArea === 'vote' && task.notice}
      </div>
      <BallotExchange proposal={selected} voting={voting} tabulating={revealing} verified={verified && proposal.settled === undefined}
        mode={packed} canCount={currentBlock > window.end && window.result === 0 && !window.progress?.proven &&
          (!window.optimistic || isTallyOpen(window.optimistic.phase))} />
    </div>
    {window?.optimistic && window.optimisticPolicy && <OptimisticTally track={selected} state={window.optimistic} policy={window.optimisticPolicy}
      verified={verified} settled={proposal.settled !== undefined || window.result !== 0} end={window.end} recountComplete={completeRecount(window)}
      wholeElectorate={window.enrollment === false} supply={window.total} />}
    <fieldset className="tabulation-panel"><legend>{t('Tabulation', 'Apuração')}</legend>
      <label>{t('Voter or token holder', 'Eleitor ou titular do token')}<input value={holder} placeholder={account || '0x…'} onChange={e => setHolder(e.target.value)} /></label>
      {(nativeETH || window?.asset) && window && <>
        <p>{t('Pin the balance snapshot within 256 blocks of closing, or submit its first proof during that window.', 'Registre o bloco de referência ou envie a primeira prova de saldo em até 256 blocos após o encerramento.')}</p>
        <button type="button" disabled={locked || !canProve} onClick={() => act('tally', () => pinWeightBlock(client, transact, window.token, window.end))}>{t('Pin balance snapshot', 'Registrar referência de saldo')}</button>
      </>}
      {nativeETH && window && <>
        <p>{t('Prove this account’s closing ETH balance before tabulating its vote or delegation. The first proof for a block also registers its header.', 'Comprove o saldo de ETH desta conta no encerramento antes de apurar o voto ou a delegação. A primeira prova de cada bloco registra também o cabeçalho.')}</p>
        <button type="button" disabled={locked || !canProve} onClick={() => act('tally', () => proveNativeBalance(client, transact, window.token, window.end, source()))}>{t('Prove ETH balance', 'Comprovar saldo de ETH')}</button>
      </>}
      {window?.view && <ViewWeightReceipt adapter={window.token} policy={window.view} close={window.end}
        allowBalance={!locked && canProve} allowSupply={!locked && currentBlock > window.end && window.result === 0} requireSupply={supplyRequired} selectHolder={setHolder} />}
      {window?.asset && !window.view && <>
        <p>{t('Use a closing-block proof to count the holder’s ERC-20 balance.', 'Comprove o saldo ERC-20 do titular no bloco de encerramento para contabilizar o peso.')}{supplyRequired && t(' This track also requires the token’s closing supply.', ' Esta votação também exige a oferta total no encerramento.')}</p>
        <button type="button" disabled={locked || !canProve} onClick={() => act('tally', () => proveERC20Weight(client, transact, window.token, window.end, source()))}>{t('Prove ERC-20 balance', 'Comprovar saldo ERC-20')}</button>
        {supplyRequired && <button type="button" disabled={locked || currentBlock <= window.end || window.result !== 0} onClick={() => act('tally', () => proveERC20Weight(client, transact, window.token, window.end))}>{t('Prove ERC-20 supply', 'Comprovar oferta ERC-20')}</button>}
      </>}
      {window && (!window.progress || window.progress.replayed === window.progress.batches) &&
        <button type="button" disabled={task.busy || currentBlock < window.end} onClick={() => act('tally', resolve)}>{t('Find effective voter', 'Consultar quem votou')}</button>}
      {!packed && <>
      <button type="button" disabled={locked || !tabulating} onClick={() => act('tally', () => send('tabulateDirect', [source()], t('Direct vote tabulated.', 'Voto direto apurado.')))}>{t('Tabulate direct vote', 'Apurar voto direto')}</button>
      <button type="button" disabled={locked || !tabulating} onClick={() => act('tally', () => send('tabulateDelegated', [source(), false], t('Delegated weight tabulated.', 'Peso delegado apurado.')))}>{t('Tabulate delegated weight', 'Apurar peso delegado')}</button></>}
      {noticeArea === 'tally' && task.notice}
    </fieldset></>}
    {!done && <div className="settlement">
      <h3>{t('Finalize and settle', 'Finalizar e concluir')}</h3>
      {finalizeHint && <p>{finalizeHint}</p>}
      {ready && <p>{t('Both tracks are final. Settling applies the outcome and may execute the proposed action. If execution reverts, you can retry.', 'As duas votações terminaram. Ao concluir, o resultado será aplicado e a ação poderá ser executada. Se a execução reverter, tente novamente.')}</p>}
      <div className="button-row">
        <button type="button" className={!ready ? 'primary' : undefined} disabled={locked || !canFinalizeAt(window, nextBlock)} onClick={() => act('outcome', () => send('finalize', [], t('Track finalized.', 'Votação finalizada.')))}>{t('Finalize track', 'Finalizar votação')}</button>
        <button type="button" className={ready ? 'primary' : undefined} disabled={locked || !ready} onClick={() => act('outcome', settle)}>{t('Settle proposal', 'Concluir proposta')}</button>
      </div>
    </div>}
    {noticeArea === 'outcome' && task.notice}
  </>;
}
