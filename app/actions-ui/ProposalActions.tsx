import { Fragment, useCallback, useEffect, useState } from 'react';
import type { Address, Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { DemocracyItem, ProposalItem } from '../model.ts';
import { address, useAction, WalletPrompt, type ActionTask } from './common.tsx';
import { governance, track, unsupportedRead } from './contracts.ts';
import { BallotExchange, useBallotBatch } from './BallotExchange.tsx';
import { acceptsVoteAt, canFinalizeAt, completeRecount, needsSupply, TrackSummary, useTrackState } from './TrackSummary.tsx';
import type { TrackState } from './TrackSummary.tsx';
import { proveNativeBalance } from './nativeEthProof.ts';
import { proveERC20Weight } from './erc20Proof.ts';
import { useViewReceipt, ViewWeightReceipt } from './ViewWeightReceipt.tsx';
import { pinWeightBlock } from './proofSnapshot.ts';
import { OptimisticTally } from './OptimisticTally.tsx';
import { expiredClaim, isTallyOpen, Phase } from './optimistic.ts';
import { parameterWinner, type OptionResult } from './parameterResults.ts';
import { parameterLabels } from './parameterValues.ts';
import { useBlockRead } from './useBlockRead.ts';

type ActionProps = { democracy: DemocracyItem; proposal: ProposalItem; verified: boolean };

const allFinal = (options: OptionResult[]) => options.every(option => option.result !== 0);

// Finalized tallies cannot change on the same chain. A new chain revision resets previous.
function useOptionResults(tracks?: readonly Address[]) {
  const { client } = useGovernance();
  const load = useCallback((blockNumber: bigint, previous?: OptionResult[]) => Promise.all((tracks ?? []).map(async (address, i) => {
    if (previous?.[i].result) return previous[i];
    const read = { abi: track, address, blockNumber };
    const [result, approves] = await Promise.all([
      client.readContract({ ...read, functionName: 'result' }),
      client.readContract({ ...read, functionName: 'results', args: [2] })
    ]);
    return { result, approves };
  })), [client, tracks]);
  const { state: results, error, retry } = useBlockRead(tracks ? load : undefined, { isComplete: allFinal });
  return { results, failed: !!error, retry };
}

export function ProposalActions(props: ActionProps) {
  const { account, client, currentBlock, refresh, transact } = useGovernance();
  const [selectedAddress, setSelectedAddress] = useState(props.proposal.approval);
  // Both operations affect the entire proposal and can outlive the selected track.
  const settlement = useAction(account);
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
  const { parameter, settled } = props.proposal;
  const options = useOptionResults(parameter?.tracks);
  const winner = options.results && parameterWinner(options.results);
  const accepted = approval.state?.result === 2 && veto.state?.result === 1;
  const canSettle = settled === undefined && !!approval.state?.result && !!veto.state?.result && (!accepted || !parameter || winner !== undefined);
  async function settle() {
    await transact({ address: props.democracy.address, abi: governance, functionName: 'executeProposal', args: [props.proposal.approval] });
    return 'Proposal settled.';
  }
  const labels = parameterLabels(parameter?.values ?? []);
  const choices = parameter?.values.map((value, i) => ({
    id: 'option-' + i, label: `Option ${i + 1} · ${labels[i]}`, address: parameter.tracks[i], value
  })) ?? [];
  const tracks = [
    { id: 'approval', label: 'Approval', address: props.proposal.approval, state: approval.state },
    { id: 'veto', label: 'Veto', address: props.proposal.veto, state: veto.state },
    ...choices
  ];
  const selected = tracks.find(t => t.address === selectedAddress) ?? tracks[0];
  return <section className="action-panel"><h2>Proposal tracks</h2>
    <div className="track-comparison"><TrackSummary name="Approval" address={props.proposal.approval} {...approval}/>
      <TrackSummary name="Veto" address={props.proposal.veto} {...veto}/></div>
    {parameter && <>
      <h3>Parameter votes</h3>
      <p>Vote on the proposal and separately on each acceptable value. Among values that pass quorum, the one with the most approval weight wins. A tie for first place or no passing value prevents execution.</p>
      {options.failed ? <button type="button" onClick={options.retry}>Retry option lookup</button> :
        <dl>{choices.map(({ value, label }, i) => {
          const tally = options.results?.[i];
          return <Fragment key={value}><dt>{label}</dt>
            <dd>{tally ? `${['Pending', 'Rejected', 'Approved'][tally.result]} · ${tally.approves} approval units` : 'Loading tally…'}</dd></Fragment>;
        })}</dl>}
      {accepted && settled === undefined && <p role="status">{winner === undefined ? 'Waiting for all parameter results.' :
        winner === null ? 'No unique winner. Settlement will make no call.' :
          <>Winning value for option {winner + 1} <code>{parameter.values[winner]}</code></>}</p>}
    </>}
    <h2>Participate</h2>
    <label>Ballot track<select value={selected.id} onChange={e => setSelectedAddress(tracks[e.currentTarget.selectedIndex].address)}>
      {tracks.map(t => <option key={t.address} value={t.id}>{t.label}</option>)}
    </select></label>
    {selected.id === 'veto' && <p>An approval on this track supports vetoing the proposal.</p>}
    {tracks.map(t => <TrackControls key={t.address} {...props} track={t} active={t === selected} />)}
    <button type="button" disabled={!props.verified || !account || settlement.busy || !canSettle}
      onClick={() => void settlement.run(settle)}>Settle proposal</button>
    {settled === undefined && (approval.state?.result === 0 || veto.state?.result === 0 || accepted && options.results?.some(o => o.result === 0)) &&
      <UnfinishedRecovery {...props} task={settlement} />}
    {settlement.notice}
  </section>;
}

type SelectedTrack = ActionProps & { selected: Address; form: ReturnType<typeof useTrackForm> };
type BallotTrack = { address: Address } & ({ value: Hex } | { state?: TrackState });

function useTrackForm() {
  const { account } = useGovernance();
  const [holder, setHolder] = useState('');
  const task = useAction(account);
  const dispute = useAction(account);
  const viewProof = useViewReceipt(account);
  const batch = useBallotBatch();
  return { holder, setHolder, task, dispute, viewProof, batch };
}

// Keep the request and its inputs together without polling inactive options.
function TrackControls({ track, active, ...props }: ActionProps & { track: BallotTrack; active: boolean }) {
  const form = useTrackForm();
  if (!active) return null;
  const shared = { ...props, selected: track.address, form };
  if ('value' in track) return <OptionTrack {...shared} value={track.value} />;
  return <div hidden={!track.state}><TrackActions {...shared} window={track.state} /></div>;
}

function OptionTrack({ value, ...props }: SelectedTrack & { value: Hex }) {
  const option = useTrackState(props.selected);
  return <>
    <TrackSummary name="Parameter sub-proposal" address={props.selected} {...option}/>
    <p>An approval on this track supports the value <code>{value}</code>.</p>
    <div hidden={!option.state}><TrackActions {...props} window={option.state} /></div>
  </>;
}

function UnfinishedRecovery({ democracy, proposal, verified, task }: ActionProps & { task: ActionTask }) {
  const { account, client, currentBlock, transact } = useGovernance();
  const load = useCallback((blockNumber: bigint) => client.readContract({ address: democracy.address, abi: governance,
    functionName: 'unfinishedCancellationBlock', args: [proposal.approval], blockNumber }).catch(unsupportedRead),
    [client, democracy.address, proposal.approval]);
  const { state: earliest, error, retry } = useBlockRead(load);
  if (error) return <fieldset><legend>Unfinished tally</legend>
    <p role="status">The cancellation deadline could not be read.</p>
    <button type="button" onClick={retry}>Retry cancellation lookup</button>
  </fieldset>;
  if (!earliest) return null;
  return <fieldset><legend>Unfinished tally</legend>
    <p>From block {String(earliest)}, anyone can cancel the proposal if a required track is unfinished. Cancellation refunds the original bond to the proposer.</p>
    <button type="button" disabled={!verified || !account || task.busy || currentBlock + 1n < earliest} onClick={() => void task.run(async () => {
      await transact({ address: democracy.address, abi: governance, functionName: 'cancelUnfinishedProposal', args: [proposal.approval], blockTag: 'pending' });
      return 'Proposal cancelled.';
    })}>Cancel unfinished proposal</button>
  </fieldset>;
}
function TrackActions({ proposal, verified, selected, window, form }: SelectedTrack & { window?: TrackState }) {
  const { account, addresses, client, currentBlock, transact } = useGovernance();
  const { holder, setHolder, task, dispute, viewProof, batch } = form;
  const packed = window?.enrollment === undefined ? undefined : { enrollmentRequired: window.enrollment, proofEnabled: !!window.proofEnabled };
  const nextBlock = currentBlock + 1n;
  const pending = proposal.settled === undefined;
  // Veto or rejection can close the action before an option's separate dispute bonds are decided.
  const liveClaim = window?.optimistic && window.optimisticPolicy && window.result === 0 &&
    (window.optimistic.phase === Phase.Asserted || window.optimistic.phase === Phase.Challenged) &&
    !expiredClaim(window.optimistic, window.optimisticPolicy, nextBlock);
  const canTally = pending || !!liveClaim;
  const voting = pending && !!window && acceptsVoteAt(window, nextBlock);
  const tabulating = pending && !!window && nextBlock > window.end && nextBlock <= window.last;
  const revealing = tabulating && nextBlock <= window.revealEnd;
  const locked = !verified || !canTally || !account || task.busy;
  const canProve = !!window && window.result === 0 && currentBlock > window.end && (!!packed || tabulating);
  const supplyRequired = !!window && needsSupply(window);
  async function send(functionName: string, args: readonly unknown[], message: string) {
    if (!verified || !(pending || (liveClaim && functionName === 'finalize'))) throw Error('Verified open track required.');
    await transact({ address: selected, abi: track, functionName, args, blockTag: 'pending' });
    return message;
  }
  const source = () => address(holder.trim() || account || '', 'token holder', true);
  const nativeETH = !!window && window.token.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  async function resolve() {
    const who = source();
    const voted = await client.readContract({ address: selected, abi: track, functionName: 'voteMap', args: [who] });
    if (voted !== 0) return `Voting address ${who} recorded its own ballot.`;
    const voter = await client.readContract({ address: selected, abi: track, functionName: 'delegateOf', args: [who] });
    return `Effective voter at snapshot block ${window?.end} is ${voter}.`;
  }
  return <><WalletPrompt />
    {!verified && <p>Signing requires verified proposal metadata and matching on-chain calldata.</p>}
    <div className="button-row">
      <button type="button" disabled={locked || !voting} onClick={() => void task.run(() => send('voteDirect', [2], 'Approval vote recorded.'))}>Vote approve</button>
      <button type="button" disabled={locked || !voting} onClick={() => void task.run(() => send('voteDirect', [1], 'Rejection vote recorded.'))}>Vote reject</button>
    </div>
    {!pending && liveClaim && <p>The proposal has settled. This option still has a bonded tally to resolve.</p>}
    <BallotExchange batch={batch} proposal={selected} voting={voting} tabulating={revealing} verified={verified && canTally}
      mode={packed} canCount={!!window && currentBlock > window.end && window.result === 0 && !window.progress?.proven &&
        (!window.optimistic || isTallyOpen(window.optimistic.phase))} />
    {window?.optimistic && window.optimisticPolicy && <OptimisticTally task={dispute} track={selected} state={window.optimistic} policy={window.optimisticPolicy}
      verified={verified} settled={!canTally || window.result !== 0} end={window.end} recountComplete={completeRecount(window)}
      wholeElectorate={window.enrollment === false} supply={window.total} />}
    <fieldset><legend>Tabulation</legend>
      <label>Voter or token holder<input value={holder} placeholder={account || '0x…'} onChange={e => setHolder(e.target.value)} /></label>
      {(nativeETH || window?.asset) && window && <>
        <p>Pin the balance snapshot within 256 blocks of closing, or submit its first proof during that window.</p>
        <button type="button" disabled={locked || !canProve} onClick={() => void task.run(() => pinWeightBlock(client, transact, window.token, window.end))}>Pin balance snapshot</button>
      </>}
      {nativeETH && window && <>
        <p>Prove this account’s closing ETH balance before tabulating its vote or delegation. The first proof for a block also registers its header.</p>
        <button type="button" disabled={locked || !canProve} onClick={() => void task.run(() => proveNativeBalance(client, transact, window.token, window.end, source()))}>Prove ETH balance</button>
      </>}
      {window?.view && <ViewWeightReceipt receipt={viewProof} adapter={window.token} policy={window.view} close={window.end}
        allowBalance={!locked && canProve} allowSupply={!locked && currentBlock > window.end && window.result === 0} requireSupply={supplyRequired} selectHolder={setHolder} />}
      {window?.asset && !window.view && <>
        <p>Use a closing-block proof to count the holder’s ERC-20 balance.{supplyRequired && ' This track also requires the token’s closing supply.'}</p>
        <button type="button" disabled={locked || !canProve} onClick={() => void task.run(() => proveERC20Weight(client, transact, window.token, window.end, source()))}>Prove ERC-20 balance</button>
        {supplyRequired && <button type="button" disabled={locked || currentBlock <= window.end || window.result !== 0} onClick={() => void task.run(() => proveERC20Weight(client, transact, window.token, window.end))}>Prove ERC-20 supply</button>}
      </>}
      {window && (!window.progress || window.progress.replayed === window.progress.batches) &&
        <button type="button" disabled={task.busy || currentBlock < window.end} onClick={() => void task.run(resolve)}>Find effective voter</button>}
      {!packed && <>
      <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDirect', [source()], 'Direct vote tabulated.'))}>Tabulate direct vote</button>
      <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDelegated', [source(), false], 'Delegated weight tabulated.'))}>Tabulate delegated weight</button></>}
    </fieldset>
    <div className="button-row">
      <button type="button" disabled={locked || !window || !canFinalizeAt(window, nextBlock)} onClick={() => void task.run(() => send('finalize', [], 'Track finalized.'))}>Finalize track</button>
    </div>{task.notice}
  </>;
}
