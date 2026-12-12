import { useEffect, useRef, useState } from 'react';
import { formatUnits, parseAbi, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { legacyTrackFallback } from '../../utils/legacyTrack.ts';
import { useGovernance } from '../governance.tsx';
import { explain } from './common.tsx';
import { tokenAbi, track, unsupportedRead } from './contracts.ts';
import { readERC20Source, storageWeightAbi } from './erc20Proof.ts';
import { ExceptionList } from './QuorumExceptions.tsx';
import type { ViewPolicy } from './viewWeight.ts';
import { cachedWeight, requiresSupply, weightErrorName } from './proofSnapshot.ts';
import { packedAbi } from './packedInbox.ts';
import { Phase, optimisticStatus, readOptimisticPolicy, readOptimisticState, type OptimisticPolicy, type OptimisticState } from './optimistic.ts';

const progressAbi = parseAbi([
  'function enrollmentRequired() view returns (bool)', 'function tallyProven() view returns (bool)', 'function batchCount() view returns (uint256)',
  'function processedBatches() view returns (uint256)', 'function coveredWeight() view returns (uint256)', 'function unrepresented() view returns (uint256)',
  'function countedHolders() view returns (uint256)', 'function enrolledCount() view returns (uint256)'
]);
type Rules = { start: bigint; end: bigint; revealEnd: bigint; delegation: Address; token: Address; asset?: Address; weth?: boolean; view?: ViewPolicy; enrollment?: boolean; proofEnabled?: boolean; optimisticPolicy?: OptimisticPolicy; decimals: number; unit: string; quorum: number; exceptions: readonly Address[]; legacy: boolean };
type State = { observedAt: bigint; last: bigint; result: number; approves: bigint; rejects: bigint; conflicts: bigint; total?: bigint;
  cachedExceptions?: bigint; supplyError?: string; effective?: string; progress?: Awaited<ReturnType<typeof tallyProgress>>; optimistic?: OptimisticState };
export type TrackState = Rules & State;
export function acceptsVoteAt(state: Pick<Rules, 'start' | 'end'>, inclusionBlock: bigint) {
  return inclusionBlock >= state.start && inclusionBlock <= state.end;
}
export function needsSupply(state: TrackState) {
  // Only a snapshot that includes the last tabulation block can rule out a late approval.
  if (state.enrollment === undefined && state.observedAt >= state.last && state.approves === 0n) return false;
  return requiresSupply(state.quorum, state.enrollment);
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
async function readRules(client: PublicClient, address: Address, blockNumber: bigint): Promise<Rules> {
  const query = { address, abi: track, blockNumber };
  const [start, end, revealEnd, delegation, token, quorum, exceptions, enrollment] = await Promise.all([
    client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'voteBlockEnd' }),
    client.readContract({ ...query, functionName: 'signedRevealBlockEnd' }), client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'token' }), client.readContract({ ...query, functionName: 'quorum' }),
    client.readContract({ ...query, functionName: 'quorumExceptions' }).catch(error => legacyTrackFallback(client, query, error)),
    client.readContract({ ...query, abi: progressAbi, functionName: 'enrollmentRequired' }).catch(unsupportedRead)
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
  return { start, end, revealEnd, delegation, token, exceptions: exceptions ?? [], legacy: exceptions === undefined,
    optimisticPolicy, proofEnabled: imageId !== zeroHash, asset: layout?.asset, view: layout && 'verifier' in layout ? layout : undefined,
    weth: !!layout && 'totalSupplySlot' in layout && layout.totalSupplySlot === undefined, enrollment, quorum, decimals: hasDecimals ? decimals.value : 0,
    unit: hasDecimals ? (symbol.status === 'fulfilled' ? symbol.value : 'tokens') : 'base units' };
}
export function useTrackState(address: Address) {
  const { account, addresses, client, currentBlock, currentBlockHash } = useGovernance();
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
      const r = canonical ? previous.rules : await readRules(client, address, currentBlock);
      const readSupply = () => r.legacy
        ? client.readContract({ address: r.token, abi: storageWeightAbi, functionName: 'totalSupplyAt', args: [r.end], blockNumber: currentBlock })
        : client.readContract({ ...query, functionName: 'quorumSupply' });
      const supplySource = currentBlock >= r.end && r.token.toLowerCase() !== addresses.NativeETHWeight?.toLowerCase();
      const canBatch = supplySource && !r.asset && r.exceptions.length > 0 && requiresSupply(r.quorum, r.enrollment);
      let supplyError: string | undefined;
      const supply = !supplySource ? undefined : (r.asset ? cachedWeight(readSupply) : readSupply()).catch(error => {
        // A failed supply lookup must not hide voting, recovery or a finalization that needs no supply.
        if (weightErrorName(error) === 'InvalidQuorumSupply') supplyError = 'Excluded balances exceed the reported supply at closing.';
        else if (canBatch || r.asset) supplyError = explain(error);
        else if (requiresSupply(r.quorum, r.enrollment)) throw error;
        return undefined;
      });
      const progressRead = r.enrollment !== undefined ? tallyProgress(client, address, currentBlock, r.enrollment) : Promise.resolve(undefined);
      const [last, result, approves, rejects, conflicts, total, cachedExceptions, effective, progress, optimistic] = await Promise.all([
        client.readContract({ ...query, functionName: 'tabulationBlockEnd' }),
        client.readContract({ ...query, functionName: 'result' }), client.readContract({ ...query, functionName: 'results', args: [2] }),
        client.readContract({ ...query, functionName: 'results', args: [1] }), client.readContract({ ...query, functionName: 'results', args: [3] }),
        supply,
        canBatch ? client.readContract({ ...query, functionName: 'cachedExceptionCount' }).catch(unsupportedRead) : undefined,
        account && currentBlock >= r.end ? (async () => {
          if (r.exceptions.includes(account)) return 'Your balance is excluded';
          const p = await progressRead;
          if (p && p.replayed !== p.batches) return undefined;
          const choice = await client.readContract({ ...query, functionName: 'voteMap', args: [account] });
          if (choice) return account;
          try { return await client.readContract({ ...query, functionName: 'delegateOf', args: [account] }); }
          catch (e) { return String(e).includes('No delegate voted') ? 'No delegate has voted' : 'Lookup unavailable'; }
        })() : undefined,
        progressRead, r.optimisticPolicy ? readOptimisticState(client, address, currentBlock, r.optimisticPolicy, account) : undefined
      ]);
      if ((await client.getBlock({ blockNumber: currentBlock })).hash !== currentBlockHash) throw Error('Chain reorganized during the track lookup.');
      if (active) {
        if (!canonical) anchor.current = { client, address, rules: r, height: currentBlock, hash: currentBlockHash };
        setState({ ...r, observedAt: currentBlock, last, result, approves, rejects, conflicts, total, cachedExceptions, supplyError,
          effective, progress, optimistic }); setError('');
      }
    }
    void load().catch(e => { if (active) { setError(explain(e)); setState(undefined); } });
    return () => { active = false; };
  }, [address, account, addresses.NativeETHWeight, client, currentBlock, currentBlockHash, attempt]);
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
    <dt>Quorum</dt><dd>{['Over 60% of voting supply', 'Over 50% of voting supply', 'Simple majority'][state.quorum]}</dd>
    <ExceptionList accounts={state.exceptions} label="Exceptions fixed at creation" />
    <dt>Approve / reject</dt><dd>{amount(state.approves)} / {amount(state.rejects)}</dd>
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
    {(state.total !== undefined || needsSupply(state)) && <><dt>{state.weth && !state.exceptions.length ? 'Reported WETH9 supply' : 'Voting supply'} at block {String(state.end)}</dt><dd>{state.total !== undefined ? amount(state.total) : state.supplyError ? 'Unavailable' : 'Snapshot pending'}</dd></>}
    {state.effective && <><dt>Your effective voter</dt><dd>{state.effective}</dd></>}
    {state.asset && <><dt>ERC-20 voting asset</dt><dd><code>{state.asset}</code></dd></>}
    {state.view && <><dt>ERC-20 view verifier</dt><dd><code>{state.view.verifier}</code></dd>
      <dt>ERC-20 view program</dt><dd><code>{state.view.imageId}</code></dd></>}
    <dt>Track address</dt><dd><code>{address}</code></dd>
    <dt>Voting weight source</dt><dd><code>{state.token}</code></dd><dt>Delegation contract</dt><dd><code>{state.delegation}</code></dd>
  </dl>{state.supplyError && <p role="alert">Voting supply unavailable. {state.supplyError} <button type="button" onClick={retry}>Retry supply lookup</button></p>}</article>;
}
