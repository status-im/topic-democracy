import { useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { DemocracyItem, ProposalItem } from '../model.ts';
import { address, useAction, WalletPrompt } from './common.tsx';
import { governance, track } from './contracts.ts';
import { BallotExchange } from './BallotExchange.tsx';
import { TrackSummary, useTrackState } from './TrackSummary.tsx';
import type { TrackState } from './TrackSummary.tsx';
import { proveNativeBalance } from './nativeEthProof.ts';

type ActionProps = { democracy: DemocracyItem; proposal: ProposalItem; verified: boolean };
export function ProposalActions(props: ActionProps) {
  const [role, setRole] = useState<'approval' | 'veto'>('approval');
  const approval = useTrackState(props.proposal.approval);
  const veto = useTrackState(props.proposal.veto);
  const selected = role === 'approval' ? approval : veto;
  const other = role === 'approval' ? veto : approval;
  return <section className="action-panel"><h2>Proposal tracks</h2>
    <div className="track-comparison"><TrackSummary name="Approval" {...approval}/><TrackSummary name="Veto" {...veto}/></div>
    <h2>Participate</h2>
    <label>Ballot track<select value={role} onChange={e => setRole(e.target.value === 'approval' ? 'approval' : 'veto')}>
      <option value="approval">Approval</option><option value="veto">Veto</option>
    </select></label>
    {role === 'veto' && <p>An approval on this track supports vetoing the proposal.</p>}
    <TrackActions key={props.proposal[role]} {...props} selected={props.proposal[role]} window={selected.state} otherResult={other.state?.result} />
  </section>;
}
function TrackActions({ democracy, proposal, verified, selected, window, otherResult }: ActionProps & { selected: Address; window?: TrackState; otherResult?: number }) {
  const { account, addresses, client, currentBlock, transact } = useGovernance();
  const [holder, setHolder] = useState('');
  const task = useAction();
  const voting = !!window && currentBlock >= window.start && currentBlock <= window.end;
  const tabulating = !!window && currentBlock > window.end && currentBlock <= window.last;
  const locked = !verified || proposal.settled !== undefined || !account || task.busy;
  async function send(functionName: string, args: readonly unknown[], message: string) {
    if (!verified || proposal.settled !== undefined) throw Error('Verified pending proposal required.');
    await transact({ address: selected, abi: track, functionName, args });
    return message;
  }
  const source = () => address(holder.trim() || account || '', 'token holder');
  const nativeETH = !!window && window.token.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  async function resolve() {
    const who = source();
    const voted = await client.readContract({ address: selected, abi: track, functionName: 'voteMap', args: [who] });
    if (voted !== 0) return `Voting address ${who} recorded its own ballot.`;
    const voter = await client.readContract({ address: selected, abi: track, functionName: 'delegateOf', args: [who] });
    return `Effective voter at snapshot block ${window?.end} is ${voter}.`;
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
    <BallotExchange proposal={selected} voting={voting} tabulating={tabulating} verified={verified && proposal.settled === undefined} />
    <fieldset><legend>Tabulation</legend>
      <label>Voter or token holder<input value={holder} placeholder={account || '0x…'} onChange={e => setHolder(e.target.value)} /></label>
      {nativeETH && window && <>
        <p>Prove this account’s closing ETH balance before tabulating its vote or delegation. The first proof for a block also registers its header.</p>
        <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => proveNativeBalance(client, transact, window.token, window.end, source()))}>Prove ETH balance</button>
      </>}
      <button type="button" disabled={task.busy || !window || currentBlock < window.end} onClick={() => void task.run(resolve)}>Find effective voter</button>
      <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDirect', [source()], 'Direct vote tabulated.'))}>Tabulate direct vote</button>
      <button type="button" disabled={locked || !tabulating} onClick={() => void task.run(() => send('tabulateDelegated', [source(), false], 'Delegated weight tabulated.'))}>Tabulate delegated weight</button>
    </fieldset>
    <div className="button-row">
      <button type="button" disabled={locked || !window || window.result !== 0 || currentBlock <= window.last} onClick={() => void task.run(() => send('finalize', [], 'Track finalized.'))}>Finalize track</button>
      <button type="button" disabled={locked || !window?.result || !otherResult} onClick={() => void task.run(settle)}>Settle proposal</button>
    </div>{task.notice}
  </>;
}
