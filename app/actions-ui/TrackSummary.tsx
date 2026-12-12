import { useEffect, useRef, useState } from 'react';
import { formatUnits, parseAbi, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import { Blank } from '../../utils/signedVote.ts';
import { explain } from './common.tsx';
import { supportsBlank, tokenAbi, track, unsupportedRead, voteLabels } from './contracts.ts';
import { readERC20Source, storageWeightAbi } from './erc20Proof.ts';
import type { ViewPolicy } from './viewWeight.ts';
import { cachedWeight } from './proofSnapshot.ts';
import { packedAbi } from './packedInbox.ts';
import { Phase, optimisticStatus, readOptimisticPolicy, readOptimisticState, type OptimisticPolicy, type OptimisticState } from './optimistic.ts';

const progressAbi = parseAbi([
  'function enrollmentRequired() view returns (bool)', 'function tallyProven() view returns (bool)', 'function batchCount() view returns (uint256)',
  'function processedBatches() view returns (uint256)', 'function coveredWeight() view returns (uint256)', 'function unrepresented() view returns (uint256)',
  'function countedHolders() view returns (uint256)', 'function enrolledCount() view returns (uint256)'
]);
type Rules = { start: bigint; end: bigint; revealEnd: bigint; delegation: Address; token: Address; asset?: Address; weth?: boolean; view?: ViewPolicy; enrollment?: boolean; proofEnabled?: boolean; optimisticPolicy?: OptimisticPolicy; decimals: number; unit: string; quorum: number; blankEnabled: boolean };
type State = { observedAt: bigint; last: bigint; result: number; approves: bigint; rejects: bigint; conflicts: bigint; blanks: bigint; total?: bigint; ownVote?: number | 'unavailable'; enrolled?: boolean; effective?: string; progress?: Awaited<ReturnType<typeof tallyProgress>>; optimistic?: OptimisticState };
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
  if (!state.progress || state.progress.proven || completeRecount(state)) return true;
  const o = state.optimistic, policy = state.optimisticPolicy;
  return !!policy && o?.phase === Phase.Asserted && !!o.claim && state.observedAt >= o.claim.reviewEnd &&
    inclusionBlock > o.claim.reviewEnd && inclusionBlock < policy.recoveryBlock;
}
async function readRules(client: PublicClient, chainId: number, address: Address, blockNumber: bigint): Promise<Rules> {
  const query = { address, abi: track, blockNumber };
  const [start, end, revealEnd, delegation, token, quorum, enrollment, blankEnabled] = await Promise.all([
    client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'voteBlockEnd' }),
    client.readContract({ ...query, functionName: 'signedRevealBlockEnd' }), client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'token' }), client.readContract({ ...query, functionName: 'quorum' }),
    client.readContract({ ...query, abi: progressAbi, functionName: 'enrollmentRequired' }).catch(unsupportedRead),
    supportsBlank(client, chainId, address, blockNumber)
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
  const [[decimals, symbol], optimisticPolicy] = await Promise.all([metadataReads, imageId !== zeroHash ? readOptimisticPolicy(client, address, blockNumber) : undefined]);
  const hasDecimals = decimals.status === 'fulfilled';
  if (optimisticPolicy && !blankEnabled) throw Error('This track uses the older optimistic tally format. Use its original dashboard to review or dispute assertions.');
  return { start, end, revealEnd, delegation, token, blankEnabled, optimisticPolicy, proofEnabled: imageId !== zeroHash, asset: layout?.asset, view: layout && 'verifier' in layout ? layout : undefined,
    weth: !!layout && 'totalSupplySlot' in layout && layout.totalSupplySlot === undefined, enrollment, quorum, decimals: hasDecimals ? decimals.value : 0,
    unit: hasDecimals ? (symbol.status === 'fulfilled' ? symbol.value : 'tokens') : 'base units' };
}
export function useTrackState(address: Address) {
  const { account, addresses, chainId, client, currentBlock, currentBlockHash } = useGovernance();
  const anchor = useRef<{ client: PublicClient; address: Address; height: bigint; hash: Hex; rules: Rules } | undefined>(undefined);
  const [state, setState] = useState<TrackState>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setState(undefined); setError(''); }, [address, client, account]);
  useEffect(() => {
    if (currentBlockHash === zeroHash) return;
    let active = true;
    const query = { address, abi: track, blockNumber: currentBlock };
    async function load() {
      const previous = anchor.current;
      const canonical = previous && previous.client === client && previous.address === address && previous.height <= currentBlock &&
        (previous.height === currentBlock ? currentBlockHash : (await client.getBlock({ blockNumber: previous.height })).hash) === previous.hash;
      const r = canonical ? previous.rules : await readRules(client, chainId, address, currentBlock);
      const readSupply = () => client.readContract({ address: r.token, abi: storageWeightAbi, functionName: 'totalSupplyAt', args: [r.end], blockNumber: currentBlock });
      const progressRead = r.enrollment !== undefined ? tallyProgress(client, address, currentBlock, r.enrollment) : Promise.resolve(undefined);
      const ownVoteRead = account && currentBlock >= r.start ? (async () => {
        const p = await progressRead;
        // During partial replay only direct votes are final. Proofs and accepted assertions
        // may leave replay unfinished forever. The closing block contains only direct votes.
        if (currentBlock > r.end && p && p.replayed !== p.batches) {
          return client.readContract({ ...query, functionName: 'voteMap', args: [account], blockNumber: r.end })
            .catch(() => 'unavailable' as const); // A pruned RPC may lack the closing state.
        }
        return client.readContract({ ...query, functionName: 'voteMap', args: [account] });
      })() : undefined;
      const [last, result, approves, rejects, conflicts, blanks, total, ownVote, enrolled, effective, progress, optimistic] = await Promise.all([
        client.readContract({ ...query, functionName: 'tabulationBlockEnd' }),
        client.readContract({ ...query, functionName: 'result' }), client.readContract({ ...query, functionName: 'results', args: [2] }),
        client.readContract({ ...query, functionName: 'results', args: [1] }), client.readContract({ ...query, functionName: 'results', args: [3] }),
        r.blankEnabled ? client.readContract({ ...query, functionName: 'results', args: [Blank] }) : 0n,
        currentBlock >= r.end && r.token.toLowerCase() !== addresses.NativeETHWeight?.toLowerCase()
          ? (r.asset ? cachedWeight(readSupply) : readSupply().catch(error => { if (r.quorum !== 2) throw error; return undefined; })) : undefined,
        ownVoteRead,
        account && r.enrollment ? client.readContract({ ...query, abi: packedAbi, functionName: 'enrolled', args: [account] }) : undefined,
        account && currentBlock >= r.end ? (async () => {
          const vote = await ownVoteRead;
          if (vote === 'unavailable') return undefined;
          if (vote) return account;
          const p = await progressRead;
          if (p && p.replayed !== p.batches) return undefined;
          try { return await client.readContract({ ...query, functionName: 'delegateOf', args: [account] }); }
          catch (e) { return String(e).includes('No delegate voted') ? 'No delegate has voted' : 'Lookup unavailable'; }
        })() : undefined,
        progressRead, r.optimisticPolicy ? readOptimisticState(client, address, currentBlock, r.optimisticPolicy, account) : undefined
      ]);
      if ((await client.getBlock({ blockNumber: currentBlock })).hash !== currentBlockHash) throw Error('Chain reorganized during the track lookup.');
      if (active) {
        if (!canonical) anchor.current = { client, address, rules: r, height: currentBlock, hash: currentBlockHash };
        setState({ ...r, observedAt: currentBlock, last, result, approves, rejects, conflicts, blanks, total, ownVote, enrolled, effective, progress, optimistic }); setError('');
      }
    }
    void load().catch(e => { if (active) { setError(explain(e)); setState(undefined); } });
    return () => { active = false; };
  }, [address, account, addresses.NativeETHWeight, chainId, client, currentBlock, currentBlockHash, attempt]);
  return { state, error, retry: () => { setError(''); setAttempt(n => n + 1); } };
}
export function TrackSummary({ name, address, state, error, retry }: { name: string; address: Address } & ReturnType<typeof useTrackState>) {
  const { currentBlock } = useGovernance();
  if (!state) return <article className="panel"><h3>{name}</h3><p role="status">{error || 'Loading track…'}</p>
    {error && <button type="button" onClick={retry}>Retry track lookup</button>}
  </article>;
  const p = state.progress;
  const acceptedClaim = state.optimistic?.phase === Phase.Accepted;
  const phase = state.result ? (state.result === 2 ? 'Approved' : 'Rejected') : currentBlock < state.start ? 'Scheduled' : currentBlock <= state.end ? 'Voting' : currentBlock < state.last ? 'Tabulation' : canFinalizeAt(state, currentBlock + 1n) ? 'Ready to finalize' : 'Tally pending';
  const amount = (n: bigint) => formatUnits(n, state.decimals) + ' ' + state.unit;
  let votingHint = '';
  if (!state.result && currentBlock < state.start && acceptsVoteAt(state, currentBlock + 1n)) votingHint = ' · Submit now for the opening block';
  if (!state.result && currentBlock === state.end) votingHint = ' · Voting submissions closed';
  return <article className="panel"><h3>{name}</h3><p className="pill">{phase}{votingHint}</p><dl>
    <dt>Voting blocks</dt><dd>{String(state.start)} – {String(state.end)}</dd>
    {p ? <><dt>Earliest finalization</dt><dd>Block {String(state.last + 1n)}, once the tally is complete</dd></> :
      <><dt>Tabulation blocks</dt><dd>{String(state.end + 1n)} – {String(state.last)}</dd>
        {state.last > state.revealEnd && <><dt>Last signed reveal</dt><dd>Block {String(state.revealEnd)}</dd></>}</>}
    <dt>Quorum</dt><dd>{['Over 60% of supply', 'Over 50% of supply', 'Simple majority'][state.quorum]}{state.blankEnabled && state.quorum !== 2 && ' excluding blank votes'}</dd>
    <dt>Approve / reject</dt><dd>{amount(state.approves)} / {amount(state.rejects)}</dd>
    {state.blankEnabled && <><dt>Blank weight</dt><dd>{amount(state.blanks)}</dd></>}
    {state.conflicts > 0n && <><dt>Conflicting ballots</dt><dd>{amount(state.conflicts)}</dd></>}
    {p && <>
      <dt>Electorate</dt><dd>{state.enrollment ? `${p.enrolled} enrolled holder${p.enrolled === 1n ? '' : 's'}` : 'Complete token electorate'}</dd>
      {state.optimistic && state.optimisticPolicy && <><dt>Tally status</dt><dd>{optimisticStatus(state.optimistic, state.optimisticPolicy, currentBlock, state.end)}</dd></>}
      {p.proven && !state.optimistic && <><dt>Tally verification</dt><dd>Validity proof accepted</dd></>}
      {!p.proven && !acceptedClaim && <><dt>Batches processed</dt><dd>{String(p.replayed)} / {String(p.batches)}</dd>
        <dt>Holders counted</dt><dd>{String(p.counted)}</dd></>}
      <dt>{acceptedClaim ? 'Asserted eligible weight' : 'Counted weight'}</dt><dd>{amount(p.covered)}</dd>
      <dt>{acceptedClaim ? 'Asserted unrepresented weight' : 'Unrepresented weight counted'}</dt><dd>{amount(p.unrepresented)}</dd>
    </>}
    {(state.total !== undefined || needsSupply(state)) && <><dt>{state.weth ? 'Reported WETH9 supply' : 'Voting supply'} at block {String(state.end)}</dt><dd>{state.total === undefined ? 'Snapshot pending' : amount(state.total)}</dd></>}
    {state.total !== undefined && state.quorum !== 2 && state.blanks > 0n && <><dt>Supply excluding blank votes</dt>
      <dd>{state.blanks < state.total ? amount(state.total - state.blanks) : 'No supply remains. This track rejects if finalized with these totals.'}</dd></>}
    {!!state.ownVote && <><dt>Your recorded ballot</dt><dd>{state.ownVote === 'unavailable'
      ? <>Unavailable. The RPC could not read your ballot at block {String(state.end)}. <button type="button" onClick={retry}>Retry ballot lookup</button></>
      : voteLabels[state.ownVote]}</dd></>}
    {state.effective && <><dt>Your effective voter</dt><dd>{state.effective}</dd></>}
    {state.asset && <><dt>ERC-20 voting asset</dt><dd><code>{state.asset}</code></dd></>}
    {state.view && <><dt>ERC-20 view verifier</dt><dd><code>{state.view.verifier}</code></dd>
      <dt>ERC-20 view program</dt><dd><code>{state.view.imageId}</code></dd></>}
    <dt>Track address</dt><dd><code>{address}</code></dd>
    <dt>Voting weight source</dt><dd><code>{state.token}</code></dd><dt>Delegation contract</dt><dd><code>{state.delegation}</code></dd>
  </dl></article>;
}
