import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { DemocracyItem, ProposalItem } from '../model.ts';
import { address, useAction, WalletPrompt } from './common.tsx';
import { governance, track, unsupportedRead } from './contracts.ts';
import { readEffectiveVoter } from './effectiveVoter.ts';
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
  return <section className="action-panel"><h2>Proposal tracks</h2>
    <div className="track-comparison"><TrackSummary name="Approval" address={props.proposal.approval} {...approval}/>
      <TrackSummary name="Veto" address={props.proposal.veto} {...veto}/></div>
    <h2>Participate</h2>
    <label>Ballot track<select value={role} onChange={e => setRole(e.target.value === 'approval' ? 'approval' : 'veto')}>
      <option value="approval">Approval</option><option value="veto">Veto</option>
    </select></label>
    {role === 'veto' && <p>An approval on this track supports vetoing the proposal.</p>}
    <div hidden={!selected.state}>
      <TrackActions key={props.proposal[role]} {...props} selected={props.proposal[role]} window={selected.state} otherResult={other.state?.result} />
    </div>
    {props.proposal.settled === undefined && (approval.state?.result === 0 || veto.state?.result === 0) &&
      <UnfinishedRecovery key={'recovery-' + props.proposal.approval} {...props} />}
  </section>;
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
  if (earliest === 'unavailable') return <fieldset><legend>Unfinished tally</legend>
    <p role="status">The cancellation deadline could not be read.</p>
    <button type="button" onClick={() => retry(n => n + 1)}>Retry cancellation lookup</button>
  </fieldset>;
  if (!earliest) return null;
  return <fieldset><legend>Unfinished tally</legend>
    <p>From block {String(earliest)}, anyone can cancel the proposal if either track is unfinished. Cancellation refunds the original bond to the proposer.</p>
    <button type="button" disabled={!verified || !account || task.busy || currentBlock + 1n < earliest} onClick={() => void task.run(async () => {
      await transact({ address: democracy.address, abi: governance, functionName: 'cancelUnfinishedProposal', args: [proposal.approval], blockTag: 'pending' });
      return 'Proposal cancelled.';
    })}>Cancel unfinished proposal</button>{task.notice}
  </fieldset>;
}
function TrackActions({ democracy, proposal, verified, selected, window, otherResult }: ActionProps & { selected: Address; window?: TrackState; otherResult?: number }) {
  const { account, addresses, client, currentBlock, transact } = useGovernance();
  const [holder, setHolder] = useState('');
  const [segmentStart, setSegmentStart] = useState('');
  const packed = window?.enrollment === undefined ? undefined : {
    enrollment: window.enrollment, proofEnabled: !!window.proofEnabled, stepsPerHolder: window.stepsPerHolder
  };
  const task = useAction();
  const nextBlock = currentBlock + 1n;
  const voting = !!window && acceptsVoteAt(window, nextBlock);
  const tabulating = !!window && nextBlock > window.end && nextBlock <= window.last;
  const revealing = tabulating && nextBlock <= window.revealEnd;
  const locked = !verified || proposal.settled !== undefined || !account || task.busy;
  const canProve = !!window && window.result === 0 && currentBlock > window.end && (!!packed || tabulating);
  const supplyRequired = !!window && needsSupply(window);
  async function send(functionName: string, args: readonly unknown[], message: string) {
    if (!verified || proposal.settled !== undefined) throw Error('Verified pending proposal required.');
    await transact({ address: selected, abi: track, functionName, args, blockTag: 'pending' });
    return message;
  }
  const source = () => address(holder.trim() || account || '', 'token holder', true);
  function precompute() {
    const start = address(segmentStart.trim(), 'starting', true);
    return send('precomputeDelegation', [start, false], `Delegation precomputed for ${start}.`);
  }
  const nativeETH = !!window && window.token.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  async function resolve() {
    const who = source();
    const { number: blockNumber, hash } = await client.getBlock({ blockTag: 'latest' });
    if (!window || blockNumber < window.end) throw Error('Wait until voting closes.');
    const voter = await readEffectiveVoter(client, selected, who, blockNumber, !!packed);
    if ((await client.getBlock({ blockNumber })).hash !== hash) throw Error('Chain reorganized during the voter lookup. Try again.');
    if (!voter) return 'No delegate has voted.';
    if (voter === who) return `Voting address ${who} recorded its own ballot.`;
    return `Effective voter at snapshot block ${window.end} is ${voter}.`;
  }
  async function settle() {
    if (!verified || proposal.settled !== undefined) throw Error('Verified pending proposal required.');
    await transact({ address: democracy.address, abi: governance, functionName: 'executeProposal', args: [proposal.approval] });
    return 'Proposal settled.';
  }
  return <><WalletPrompt />
    {!verified && <p>Signing requires verified proposal metadata and matching on-chain calldata.</p>}
    <div className="button-row">
      <button type="button" disabled={locked || !voting} onClick={() => void task.run(() => send('voteDirect', [2], 'Approval vote recorded.'))}>Vote approve</button>
      <button type="button" disabled={locked || !voting} onClick={() => void task.run(() => send('voteDirect', [1], 'Rejection vote recorded.'))}>Vote reject</button>
    </div>
    <BallotExchange proposal={selected} voting={voting} tabulating={revealing} verified={verified && proposal.settled === undefined}
      mode={packed} canCount={!!window && currentBlock > window.end && window.result === 0 && !window.progress?.proven &&
        (!window.optimistic || isTallyOpen(window.optimistic.phase))} />
    {window?.optimistic && window.optimisticPolicy && <OptimisticTally track={selected} state={window.optimistic} policy={window.optimisticPolicy}
      verified={verified} settled={proposal.settled !== undefined || window.result !== 0} end={window.end} recountComplete={completeRecount(window)}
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
      {window?.view && <ViewWeightReceipt adapter={window.token} policy={window.view} close={window.end}
        allowBalance={!locked && canProve} allowSupply={!locked && currentBlock > window.end && window.result === 0} requireSupply={supplyRequired} selectHolder={setHolder} />}
      {window?.asset && !window.view && <>
        <p>Use a closing-block proof to count the holder’s ERC-20 balance.{supplyRequired && ' This track also requires the token’s closing supply.'}</p>
        <button type="button" disabled={locked || !canProve} onClick={() => void task.run(() => proveERC20Weight(client, transact, window.token, window.end, source()))}>Prove ERC-20 balance</button>
        {supplyRequired && <button type="button" disabled={locked || currentBlock <= window.end || window.result !== 0} onClick={() => void task.run(() => proveERC20Weight(client, transact, window.token, window.end))}>Prove ERC-20 supply</button>}
      </>}
      {window && (!window.progress || window.progress.replayed === window.progress.batches) &&
        <button type="button" disabled={task.busy || currentBlock < window.end || window.observedAt < window.end} onClick={() => void task.run(resolve)}>Find effective voter</button>}
      {!packed && <>
        <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDirect', [source()], 'Direct vote tabulated.'))}>Tabulate direct vote</button>
        <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDelegated', [source(), true], 'Delegated weight tabulated.'))}>Tabulate delegated weight</button>
        {tabulating && <details>
          <summary>Precompute a long delegation chain</summary>
          <p>Start a few steps before the delegate who voted. Work back toward the holder one segment at a time, then select “Tabulate delegated weight” above.</p>
          {revealing && window.last > window.revealEnd && <p>Each new voter revealed on this track clears its cache. To avoid repeating work, wait until block {String(window.revealEnd)} is mined.</p>}
          <label>Starting address<input value={segmentStart} onChange={e => setSegmentStart(e.target.value)} placeholder="0x…" /></label>
          <button type="button" disabled={locked} onClick={() => void task.run(precompute)}>Precompute delegation</button>
        </details>}
      </>}
    </fieldset>
    <div className="button-row">
      <button type="button" disabled={locked || !window || !canFinalizeAt(window, nextBlock)} onClick={() => void task.run(() => send('finalize', [], 'Track finalized.'))}>Finalize track</button>
      <button type="button" disabled={locked || !window?.result || !otherResult} onClick={() => void task.run(settle)}>Settle proposal</button>
    </div>{task.notice}
  </>;
}
