import { useEffect, useRef, useState } from 'react';
import { formatUnits, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import { explain } from './common.tsx';
import { tokenAbi, track } from './contracts.ts';

type Rules = { start: bigint; end: bigint; last: bigint; delegation: Address; token: Address; decimals: number; unit: string; quorum: number };
type State = { result: number; approves: bigint; rejects: bigint; conflicts: bigint; total?: bigint; effective?: string };
export type TrackState = Rules & State;
async function readRules(client: PublicClient, address: Address, blockNumber: bigint): Promise<Rules> {
  const query = { address, abi: track, blockNumber };
  const [start, end, last, delegation, token, quorum] = await Promise.all([
    client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'voteBlockEnd' }),
    client.readContract({ ...query, functionName: 'tabulationBlockEnd' }), client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'token' }), client.readContract({ ...query, functionName: 'quorum' })
  ]);
  const [decimals, symbol] = await Promise.allSettled([
    client.readContract({ address: token, abi: tokenAbi, functionName: 'decimals', blockNumber }),
    client.readContract({ address: token, abi: tokenAbi, functionName: 'symbol', blockNumber })
  ]);
  const hasDecimals = decimals.status === 'fulfilled';
  return { start, end, last, delegation, token, quorum, decimals: hasDecimals ? decimals.value : 0,
    unit: hasDecimals ? (symbol.status === 'fulfilled' ? symbol.value : 'tokens') : 'base units' };
}
export function useTrackState(address: Address) {
  const { account, addresses, client, currentBlock, currentBlockHash } = useGovernance();
  const anchor = useRef<{ client: PublicClient; address: Address; height: bigint; hash: Hex; rules: Rules } | undefined>(undefined);
  const [state, setState] = useState<TrackState>();
  const [error, setError] = useState('');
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
      const [result, approves, rejects, conflicts, total, effective] = await Promise.all([
        client.readContract({ ...query, functionName: 'result' }), client.readContract({ ...query, functionName: 'results', args: [2] }),
        client.readContract({ ...query, functionName: 'results', args: [1] }), client.readContract({ ...query, functionName: 'results', args: [3] }),
        currentBlock >= r.end && r.token.toLowerCase() !== addresses.NativeETHWeight?.toLowerCase()
          ? client.readContract({ address: r.token, abi: tokenAbi, functionName: 'totalSupplyAt', args: [r.end], blockNumber: currentBlock })
              .catch(error => { if (r.quorum !== 2) throw error; return undefined; }) : undefined,
        account && currentBlock >= r.end ? (async () => {
          const choice = await client.readContract({ ...query, functionName: 'voteMap', args: [account] });
          if (choice) return account;
          try { return await client.readContract({ ...query, functionName: 'delegateOf', args: [account] }); }
          catch (e) { return String(e).includes('No delegate voted') ? 'No delegate has voted' : 'Lookup unavailable'; }
        })() : undefined
      ]);
      if ((await client.getBlock({ blockNumber: currentBlock })).hash !== currentBlockHash) throw Error('Chain reorganized during the track lookup.');
      if (active) {
        if (!canonical) anchor.current = { client, address, rules: r, height: currentBlock, hash: currentBlockHash };
        setState({ ...r, result, approves, rejects, conflicts, total, effective }); setError('');
      }
    }
    void load().catch(e => { if (active) { setError(explain(e)); setState(undefined); } });
    return () => { active = false; };
  }, [address, account, addresses.NativeETHWeight, client, currentBlock, currentBlockHash]);
  return { state, error };
}
export function TrackSummary({ name, state, error }: { name: string; state?: TrackState; error: string }) {
  const { currentBlock } = useGovernance();
  if (!state) return <article className="panel"><h3>{name}</h3><p role="status">{error || 'Loading track…'}</p></article>;
  const phase = state.result ? (state.result === 2 ? 'Approved' : 'Rejected') : currentBlock < state.start ? 'Scheduled' : currentBlock <= state.end ? 'Voting' : currentBlock <= state.last ? 'Tabulation' : 'Ready to finalize';
  const amount = (n: bigint) => formatUnits(n, state.decimals) + ' ' + state.unit;
  return <article className="panel"><h3>{name}</h3><p className="pill">{phase}</p><dl>
    <dt>Voting blocks</dt><dd>{String(state.start)} – {String(state.end)}</dd>
    <dt>Tabulation blocks</dt><dd>{String(state.end + 1n)} – {String(state.last)}</dd>
    <dt>Quorum</dt><dd>{['Over 60% of supply', 'Over 50% of supply', 'Simple majority'][state.quorum]}</dd>
    <dt>Approve / reject</dt><dd>{amount(state.approves)} / {amount(state.rejects)}</dd>
    {state.conflicts > 0n && <><dt>Conflicting ballots</dt><dd>{amount(state.conflicts)}</dd></>}
    {(state.total !== undefined || state.quorum !== 2) && <><dt>Voting supply at block {String(state.end)}</dt><dd>{state.total === undefined ? 'Snapshot pending' : amount(state.total)}</dd></>}
    {state.effective && <><dt>Your effective voter</dt><dd>{state.effective}</dd></>}
    <dt>Voting token</dt><dd><code>{state.token}</code></dd><dt>Delegation contract</dt><dd><code>{state.delegation}</code></dd>
  </dl></article>;
}
