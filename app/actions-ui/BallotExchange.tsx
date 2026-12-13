import { useLayoutEffect, useRef, useState } from 'react';
import { keccak256, parseEventLogs } from 'viem';
import type { Address, Hex, TransactionReceipt } from 'viem';
import { ballot, Blank, isChoice, type Choice } from '../../utils/signedVote.ts';
import { useGovernance } from '../governance.tsx';
import { supportsBlank, track, voteLabels } from './contracts.ts';
import { uint, useAction } from './common.tsx';
import { leafFor, makeFile, mergeBallots, readBallotFile, treeFor } from './ballotFiles.ts';
import type { SignedBallot } from './ballotFiles.ts';
import { findBallotReceipt, packedAbi, packBallots } from './packedInbox.ts';
import { PackedTally } from './PackedTally.tsx';
import { readRelayStatus, submitToRelay } from './ballotRelay.ts';

function download(name: string, contents: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = name;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function RelayStatus({ url, proposal, id }: { url: string; proposal: Address; id: Hex }) {
  const task = useAction();
  return <div><p>Relay receipt ID <code>{id}</code></p>
    <button type="button" disabled={task.busy} onClick={() => void task.run(() => readRelayStatus(url, proposal, id))}>Refresh relay status</button>
    {task.notice}</div>;
}

export function BallotExchange({ proposal, blankEnabled, voting, tabulating, verified, mode, canCount }: {
  proposal: Address; blankEnabled: boolean; voting: boolean; tabulating: boolean; verified: boolean;
  mode?: { enrollmentRequired: boolean; proofEnabled: boolean }; canCount: boolean
}) {
  const { account, chainId, client, sign, transact, relayerUrl } = useGovernance();
  const [votes, setVotes] = useState<SignedBallot[]>([]);
  const [requestedChoice, setChoice] = useState<Choice>(2);
  // Connecting a wallet briefly hides the track while its rules reload.
  const choice = requestedChoice === Blank && !blankEnabled ? '' : requestedChoice;
  const [position, setPosition] = useState('');
  const [selected, setSelected] = useState(0);
  const task = useAction();
  const pending = useRef<AbortController>(null);
  const [showNotice, setShowNotice] = useState(false);
  // A reorg may replace the track at the same address. Keep the user's batch,
  // but discard results and pending side effects from the old implementation.
  useLayoutEffect(() => {
    setShowNotice(false);
    return () => pending.current?.abort();
  }, [client, chainId, proposal, blankEnabled]);
  function run(action: (signal: AbortSignal) => Promise<string | void>) {
    if (task.busy) return;
    const controller = new AbortController();
    pending.current = controller;
    setShowNotice(true);
    void task.run(() => action(controller.signal));
  }
  const tree = votes.length ? treeFor(chainId, proposal, votes) : undefined;
  const prefix = 'ballots-' + chainId + '-' + proposal;
  const locked = !verified || !account || task.busy;
  const relay = mode ? relayerUrl : undefined;
  const unsupported = !blankEnabled && votes.some(v => v.choice === Blank);
  const selectedId = relay && votes[selected] ? leafFor(chainId, proposal, votes[selected]) : undefined;
  async function checkSupport(signal: AbortSignal, hasBlank: boolean, receipt?: TransactionReceipt) {
    signal.throwIfAborted();
    if (!hasBlank) return;
    const anchor = receipt ? { number: receipt.blockNumber, hash: receipt.blockHash } : await client.getBlock({ blockTag: 'latest' });
    if (!blankEnabled || !await supportsBlank(client, chainId, proposal, anchor.number)) throw Error('This track does not accept blank votes.');
    if ((await client.getBlock({ blockNumber: anchor.number })).hash !== anchor.hash) throw Error('The chain reorganized. Review the updated track.');
    signal.throwIfAborted();
  }
  async function signVote(signal: AbortSignal, sponsored = false) {
    if (!account || !verified || !voting) throw Error('A verified proposal and an open voting period are required.');
    if (!isChoice(choice)) throw Error('Choose a ballot before signing.');
    await checkSupport(signal, choice === Blank);
    const signature = await sign(ballot(chainId, proposal, choice));
    const file = makeFile(chainId, proposal, [{ choice, voter: account, signature }]);
    const { votes: checked } = await readBallotFile(JSON.stringify(file), chainId, proposal);
    await checkSupport(signal, choice === Blank);
    const merged = mergeBallots(chainId, proposal, [...votes, ...checked]);
    setVotes(merged); if (merged.length !== votes.length) setPosition('');
    download(prefix + '-' + account + '.json', file);
    if (sponsored && relay) {
      setSelected(merged.findIndex(v => v.signature === checked[0].signature && v.voter === checked[0].voter));
      return submitToRelay(relay, chainId, proposal, checked);
    }
    return 'Ballot signed and exported. Publish it in a batch before voting closes.';
  }
  async function load(signal: AbortSignal, files: File[]) {
    if (!files.length) return;
    if (files.length > 128 || files.reduce((n, f) => n + f.size, 0) > 512 * 1024) throw Error('Import up to 128 files and 512 KiB at a time.');
    let merged = votes;
    let suggested = position;
    for (const file of files) {
      const batch = await readBallotFile(await file.text(), chainId, proposal);
      signal.throwIfAborted();
      if (!blankEnabled && batch.votes.some(v => v.choice === Blank)) throw Error('This track does not accept blank votes.');
      const next = mergeBallots(chainId, proposal, [...merged, ...batch.votes]);
      if (next.length !== merged.length) suggested = '';
      if (batch.position !== undefined && treeFor(chainId, proposal, next).root === treeFor(chainId, proposal, batch.votes).root) suggested = batch.position;
      merged = next;
    }
    setVotes(merged); setPosition(suggested);
    return `${merged.length} verified ballot${merged.length === 1 ? '' : 's'} in this batch.`;
  }
  async function publish(signal: AbortSignal, items = votes) {
    if (!tree || !verified || !voting) throw Error('Import ballots during voting.');
    const hasBlank = items.some(v => v.choice === Blank);
    await checkSupport(signal, hasBlank);
    if (mode) {
      const records = packBallots(items);
      const receipt = await transact({ address: proposal, abi: packedAbi, functionName: 'submitBallots', args: [records], blockTag: 'pending' });
      await checkSupport(signal, hasBlank, receipt);
      const event = parseEventLogs({ logs: receipt.logs, abi: packedAbi, eventName: 'BallotBatch' })
        .find(e => e.address.toLowerCase() === proposal.toLowerCase() && e.args.bodyHash === keccak256(records) && e.args.records === records);
      if (!event) throw Error('The receipt did not contain the expected ballots.');
      const pos = event.args.batch.toString();
      setPosition(items.length === votes.length ? pos : ''); download(prefix + '-inbox-' + pos + '.json', makeFile(chainId, proposal, items, pos));
      return `Published ${items.length} ${items.length === 1 ? 'ballot' : 'ballots'} in inbox batch ${pos}.`;
    }
    const receipt = await transact({ address: proposal, abi: track, functionName: 'voteSigned', args: [tree.root], blockTag: 'pending' });
    await checkSupport(signal, hasBlank, receipt);
    const event = parseEventLogs({ logs: receipt.logs, abi: track, eventName: 'VoteSignatures' }).find(e => e.address.toLowerCase() === proposal.toLowerCase() && e.args.merkleTree === tree.root);
    if (!event) throw Error('Transaction confirmed. Resolve its root position from the receipt.');
    const pos = event.args.position.toString();
    setPosition(pos); download(prefix + '-batch-' + pos + '.json', makeFile(chainId, proposal, votes, pos));
    return `Ballot root published at position ${pos}. The downloaded batch contains all proof inputs.`;
  }
  async function checkReceipt() {
    const index = position.trim() === '' ? undefined : uint(position, 'inbox batch');
    const { match, asOf } = await findBallotReceipt(client, proposal, votes[selected], index);
    if (match) return `Ballot confirmed in batch ${match.batch}, record ${match.record}, at block ${match.blockNumber}.`;
    return `Ballot absent from ${index === undefined ? 'the published inbox' : 'batch ' + index} through block ${asOf}.` +
      (voting ? ' Anyone can publish this signed ballot before voting closes.' : '');
  }
  async function reveal(signal: AbortSignal) {
    if (!tree || !verified || !tabulating || !votes[selected]) throw Error('Choose a committed ballot during tabulation.');
    const pos = uint(position, 'root position');
    const committed = await client.readContract({ address: proposal, abi: track, functionName: 'signatures', args: [pos] });
    if (committed.toLowerCase() !== tree.root) throw Error('The batch does not match the on-chain root at this position. Import the complete published batch.');
    const vote = votes[selected];
    await checkSupport(signal, vote.choice === Blank);
    await transact({ address: proposal, abi: track, functionName: 'tabulateSigned', args: [vote.choice, pos, tree.proof(leafFor(chainId, proposal, vote)), vote.signature], blockTag: 'pending' });
    return 'Signed ballot revealed and tabulated.';
  }
  return <details className="ballot-exchange"><summary>Portable signed ballots</summary>
    <fieldset disabled={task.busy}><legend>Sign a ballot</legend>
      <label>Ballot choice<select value={choice} onChange={e => {
        const value = Number(e.target.value);
        if (isChoice(value)) setChoice(value);
      }}>
        {choice === '' && <option value="" disabled>Choose a ballot</option>}
        {[2, 1, Blank].map(value => (value !== Blank || blankEnabled) && <option key={value} value={value}>{voteLabels[value]}</option>)}
      </select></label>
      <small>If two different signed choices are proven on this track, your weight counts as a conflict. A direct vote overrides your signed choices.</small>
      <button type="button" disabled={locked || !voting || !choice} onClick={() => run(signVote)}>Sign ballot file</button>
      {relay && <><button type="button" disabled={locked || !voting || !choice} onClick={() => run(signal => signVote(signal, true))}>Sign and send to relayer</button>
        <small>Request gas sponsorship from {new URL(relay).host}.</small></>}
    </fieldset>
    <fieldset disabled={task.busy}><legend>Collect and publish</legend>
      <label>Import ballot files<input type="file" multiple accept=".json,application/json" onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; run(signal => load(signal, files)); }} /></label>
      {tree && <><p>{votes.length} distinct ballots</p><p>{mode ? 'Inbox batch hash' : 'Batch root'} <code>{mode ? keccak256(packBallots(votes)) : tree.root}</code></p>
        <button type="button" onClick={() => download(prefix + '-batch.json', makeFile(chainId, proposal, votes, position))}>Export batch</button>
        <button type="button" onClick={() => { setVotes([]); setPosition(''); setSelected(0); setShowNotice(false); }}>Clear batch</button></>}
      {unsupported && <p role="alert">This track does not accept blank votes. Clear this batch before continuing.</p>}
      {relay && <button type="button" disabled={!verified || !voting || !tree || unsupported} onClick={() => run(async signal => {
        await checkSupport(signal, votes.some(v => v.choice === Blank));
        return submitToRelay(relay, chainId, proposal, votes);
      })}>Send ballots to relayer</button>}
      <button type="button" disabled={locked || !voting || !tree || unsupported} onClick={() => run(publish)}>{mode ? 'Publish ballots to inbox' : 'Publish ballot root'}</button>
    </fieldset>
    {tree && !unsupported && <fieldset disabled={task.busy}><legend>{mode ? 'Check inbox receipt' : 'Reveal a committed ballot'}</legend>
      <label>{mode ? 'Inbox batch position (optional)' : 'On-chain root position'}<input value={position} onChange={e => { setPosition(e.target.value); setShowNotice(false); }} inputMode="numeric" placeholder={mode ? 'Search all published batches' : undefined} /></label>
      <label>{mode ? 'Signed ballot' : 'Ballot to reveal'}<select value={selected} onChange={e => { setSelected(Number(e.target.value)); setShowNotice(false); }}>{votes.map((v, i) => <option key={v.signature + v.voter} value={i}>{v.voter} · {voteLabels[v.choice]}</option>)}</select></label>
      {relay && selectedId && <RelayStatus key={relay + selectedId} url={relay} proposal={proposal} id={selectedId} />}
      {mode ? <><button type="button" onClick={() => run(checkReceipt)}>Check ballot inclusion</button>
        {votes.length > 1 && <button type="button" disabled={locked || !voting} onClick={() => run(signal => publish(signal, [votes[selected]]))}>Publish selected ballot</button>}</> :
        <button type="button" disabled={locked || !tabulating || position === ''} onClick={() => run(reveal)}>Reveal selected ballot</button>}
    </fieldset>}
    {showNotice && task.notice}
    {mode && <PackedTally proposal={proposal} voting={voting} verified={verified} canCount={canCount}
      enrollment={mode.enrollmentRequired} proofEnabled={mode.proofEnabled && blankEnabled} />}
    {mode?.proofEnabled && !blankEnabled && <p>This track requires its original dashboard to submit a tally receipt.</p>}
  </details>;
}
