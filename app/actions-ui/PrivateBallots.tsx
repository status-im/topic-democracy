import { useState } from 'react';
import { bytesToHex, getAddress, parseEventLogs, recoverTypedDataAddress, sha256, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import { privateRelayId } from '../../utils/privateEnvelope.ts';
import { address, hex, uint, useAction } from './common.tsx';
import { downloadBallot } from './ballotFiles.ts';
import { findPrivateReceipt, privateAbi, privateCommand, readProvenEnvelope, walletPairing, type PrivateEnvelope } from './privateInbox.ts';
import { readRelayStatus } from './ballotRelay.ts';
import { packedAbi } from './packedInbox.ts';
import { needsSupply, type TrackState } from './TrackSummary.tsx';
import { proveERC20Weight } from './erc20Proof.ts';
import { pinWeightBlock } from './proofSnapshot.ts';
import { ViewWeightReceipt } from './ViewWeightReceipt.tsx';

export function PrivateBallots({ state, data, admissionImageId, verified, settled }: {
  state: TrackState; data: NonNullable<TrackState['privateTrack']>; admissionImageId: Hex; verified: boolean; settled: boolean
}) {
  const { account, chainId, client, currentBlock, privateRelayerUrl, sign, transact } = useGovernance();
  const [key, setKey] = useState(''), [holder, setHolder] = useState('');
  const [pairing, setPairing] = useState(''), [choice, setChoice] = useState<1 | 2>(2), [kind, setKind] = useState<0 | 1>(0);
  const [ballot, setBallot] = useState<PrivateEnvelope>(), [id, setId] = useState(''), [position, setPosition] = useState('');
  const [relayId, setRelayId] = useState<Hex>();
  const [proving, setProving] = useState(false);
  const task = useAction();
  const track = state.address;
  const beforeClose = currentBlock < state.end;
  const voting = currentBlock + 1n >= state.start && beforeClose;
  const writable = verified && !settled && !task.busy;
  const canSubmit = writable && voting && data.key !== zeroHash;
  const call = { address: track, abi: privateAbi, blockTag: 'pending' as const };
  function load(next: PrivateEnvelope) {
    setBallot(next); setId(sha256(next.envelope)); setPosition(''); setRelayId(undefined);
  }
  async function prove() {
    if (!account || !verified || !beforeClose || data.key === zeroHash) throw Error('Select an active private track with a pinned encryption key.');
    const { url, bearer } = walletPairing(pairing);
    const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const typed = privateCommand(chainId, track, data.config, choice, salt);
    const signature = kind === 0 ? await sign(typed) : '0x';
    if (kind === 0 && getAddress(await recoverTypedDataAddress({ ...typed, signature })) !== getAddress(account)) throw Error('The signing account changed.');
    setPairing(''); setProving(true);
    try {
      const reply = await fetch(url, { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
        body: JSON.stringify({ chainId, track, action: data.action, encryptionKey: data.key, admissionImageId,
          tallyImageId: data.image, kind, account, choice, salt, signature }) });
      if (!reply.ok) throw Error('Local proving failed. Start a fresh one-use prover and try again.');
      const result = readProvenEnvelope(await reply.json(), chainId, track);
      if (kind !== result.kind || getAddress(result.caller) !== (kind === 0 ? zeroAddress : getAddress(account))) throw Error('The prover returned a different authorization mode.');
      load(result);
      return 'Encrypted ballot ready to publish. Keep the inclusion receipt to check it later.';
    } finally { setProving(false); }
  }
  async function publish() {
    if (!ballot || !account || !canSubmit) throw Error('A proven encrypted ballot and open voting period are required.');
    const direct = ballot.kind === 1;
    if (direct && getAddress(account) !== ballot.caller) throw Error('Connect the wallet authorized for this direct command.');
    const receipt = direct ? await transact({ ...call, functionName: 'voteEncrypted', args: [ballot.envelope, ballot.seal] }) :
      await transact({ ...call, functionName: 'submitEncrypted', args: [[ballot.envelope], [ballot.seal]] });
    const event = parseEventLogs({ logs: receipt.logs, abi: privateAbi,
      eventName: ['EncryptedBallot', 'SponsoredBallotAlreadyIncluded'] }).find(e =>
      getAddress(e.address) === getAddress(track) && e.args.envelopeHash === sha256(ballot.envelope) &&
      (e.eventName === 'EncryptedBallot' ? e.args.envelope === ballot.envelope && e.args.caller === ballot.caller : !direct));
    if (!event) throw Error('Missing the matching ciphertext in the transaction receipt.');
    setId(event.args.envelopeHash); setPosition(String(event.args.index));
    if (event.eventName === 'SponsoredBallotAlreadyIncluded') return 'Encrypted ballot already included at position ' + event.args.index + '.';
    return 'Encrypted ballot included at position ' + event.args.index + '.';
  }
  async function relay() {
    if (!ballot || ballot.kind !== 0 || !privateRelayerUrl || !canSubmit) throw Error('Choose a sponsored envelope during the voting period.');
    const payload = { version: 1, chainId, proposal: track, envelope: ballot.envelope, seal: ballot.seal };
    const res = await fetch(privateRelayerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000), body: JSON.stringify(payload) });
    const receipt = await res.json();
    const expected = privateRelayId(chainId, track, ballot.envelope);
    if (res.status !== 202 || receipt.ids?.length !== 1 || receipt.ids[0] !== expected) throw Error('The relayer did not acknowledge this envelope.');
    setRelayId(expected); return 'Relayer acknowledged the encrypted ballot. Check its on-chain inclusion before closing.';
  }
  async function tally(file: File) {
    if (file.size > 32 * 1024) throw Error('Private tally receipt exceeds 32 KiB.');
    const proof = JSON.parse(await file.text());
    if (proof.imageId !== data.image || !Array.isArray(proof.totals) || proof.totals.length !== 5) throw Error('Choose a receipt for the pinned private tally program.');
    const totals = proof.totals.map((t: string) => uint(t, 'tally total')) as [bigint,bigint,bigint,bigint,bigint];
    const journal = hex(proof.journal, 'private tally journal', 17 * 32);
    const digest = await client.readContract({ address: track, abi: packedAbi, functionName: 'journalDigest', args: [totals] });
    if (sha256(journal) !== digest) throw Error('The private receipt does not match the pinned snapshot, key and inbox.');
    await transact({ address: track, abi: packedAbi, functionName: 'submitTallyProof', args: [hex(proof.seal, 'tally seal', 260), ...totals] });
    return 'Private tally proof accepted.';
  }
  const closed = currentBlock > state.end;
  const needsWeight = !!state.asset && needsSupply(state) && state.total === undefined;
  return <section aria-label="Private voting"><h3>Encrypted ballots</h3>
    <p>Only the coordinator can decrypt the ballots. Its wallet address is <code>{data.coordinator}</code>. Aggregate results and direct voters’ addresses are public.</p>
    {data.key === zeroHash ? <fieldset><legend>Track encryption key</legend>
      <p>Waiting for the coordinator to pin this track’s public key.</p>
      {account && getAddress(account) === data.coordinator && beforeClose && <><label>X25519 public key<input spellCheck={false} value={key} onChange={e => setKey(e.target.value)} /></label>
        <button type="button" disabled={!writable} onClick={() => void task.run(async () => {
          await transact({ ...call, functionName: 'setEncryptionKey', args: [hex(key, 'public key', 32)] }); return 'Track encryption key pinned.';
        })}>Pin track encryption key</button></>}</fieldset> : <p>Encryption key <code>{data.key}</code></p>}
    {state.enrollment && !closed && <fieldset><legend>Enrolled electorate</legend>
      <label>Holder to enroll<input spellCheck={false} placeholder={account} value={holder} onChange={e => setHolder(e.target.value)} /></label>
      <button type="button" disabled={!account || !writable || !voting} onClick={() => void task.run(async () => {
        await transact({ address: track, abi: packedAbi, blockTag: 'pending', functionName: 'enroll', args: [[address(holder.trim() || account || '', 'holder', true)]] });
        return 'Holder enrolled on this track.';
      })}>Enroll holder</button></fieldset>}
    {!settled && beforeClose && data.key !== zeroHash && <fieldset disabled={!verified || task.busy}><legend>Prepare on this device</legend>
      <p>Start the wallet prover on this computer with <code>{'node scripts/private-wallet-prover.ts ' + window.location.origin}</code>. You can prepare a ballot before voting opens.</p>
      <label>One-use local prover connection<input type="password" autoComplete="off" value={pairing} onChange={e => setPairing(e.target.value)} /></label>
      <label>Authorization<select value={kind} onChange={e => setKind(e.target.value === '1' ? 1 : 0)}><option value="0">Wallet signature · anyone can publish</option><option value="1">Direct override · publish from your wallet</option></select></label>
      <label>Private choice<select value={choice} onChange={e => setChoice(e.target.value === '1' ? 1 : 2)}><option value="2">Approve</option><option value="1">Reject</option></select></label>
      <p>Your wallet sees the choice when signing. The local prover uses it to encrypt and prove the command. A new direct command replaces your earlier choices on this track.</p>
      <button type="button" disabled={!account || !pairing} onClick={() => void task.run(prove)}>Generate encrypted ballot locally</button></fieldset>}
    <fieldset disabled={task.busy}><legend>Publish or check a ballot</legend>
      <label>Import encrypted ballot or inclusion receipt<input type="file" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
        void task.run(async () => {
          if (file.size > 16 * 1024) throw Error('Encrypted ballot file exceeds 16 KiB.');
          const v = JSON.parse(await file.text());
          if (v.format === 'private-inclusion' && v.version === 1 && v.chainId === chainId && getAddress(v.track) === getAddress(track)) {
            setId(hex(v.envelopeHash, 'ciphertext hash', 32)); setPosition(v.index === undefined ? '' : String(uint(v.index, 'inbox position')));
            setBallot(undefined); setRelayId(undefined); return 'Inclusion receipt loaded.';
          }
          load(readProvenEnvelope(v, chainId, track)); return 'Encrypted ballot loaded.';
        });
      }} /></label>
      {ballot && <><button type="button" onClick={() => downloadBallot('encrypted-ballot.json', ballot)}>Export encrypted ballot</button>
        <button type="button" disabled={!canSubmit || !account || (ballot.kind === 1 && ballot.caller !== account)} onClick={() => void task.run(publish)}>{ballot.kind === 1 ? 'Publish direct encrypted override' : 'Publish encrypted ballot'}</button>
        {privateRelayerUrl && ballot.kind === 0 && <button type="button" disabled={!canSubmit} onClick={() => void task.run(relay)}>Send ciphertext to relayer</button>}</>}
      {relayId && privateRelayerUrl && <button type="button" onClick={() => void task.run(() => readRelayStatus(privateRelayerUrl, track, relayId, true))}>Refresh private relay status</button>}
      <label>Ciphertext hash<input value={id} onChange={e => { setId(e.target.value); setPosition(''); }} spellCheck={false} /></label>
      <label>Inbox position (optional)<input value={position} onChange={e => setPosition(e.target.value)} inputMode="numeric" /></label>
      <button type="button" disabled={!id} onClick={() => void task.run(async () => {
        const r = await findPrivateReceipt(client, track, hex(id.trim(), 'ciphertext hash', 32), state.start, state.end, position === '' ? undefined : uint(position, 'inbox position'));
        if (r.match === undefined) return position === ''
          ? 'Inclusion could not be verified from this RPC through block ' + r.asOf + '. Enter the inbox position from your receipt or try another RPC.'
          : 'The ciphertext does not match that inbox position through block ' + r.asOf + '.';
        setPosition(String(r.match)); return 'Ciphertext confirmed at position ' + r.match + ' through block ' + r.asOf + '.';
      })}>Check ciphertext inclusion</button>
      {id && <button type="button" onClick={() => void task.run(async () => {
        downloadBallot('private-inclusion.json', { format: 'private-inclusion', version: 1, chainId, track, envelopeHash: hex(id.trim(), 'ciphertext hash', 32),
          ...(position !== '' && { index: String(uint(position, 'inbox position')) }) });
      })}>Save inclusion receipt</button>}
    </fieldset>
    {closed && !settled && (!data.proven || needsWeight) && <fieldset disabled={!account || !verified || task.busy}><legend>Private tally proof</legend>
      {needsWeight && state.view && <ViewWeightReceipt adapter={state.token} policy={state.view} close={state.end} allowSupply allowBalance={false} requireSupply selectHolder={() => {}} />}
      {needsWeight && <button type="button" onClick={() => void task.run(() => pinWeightBlock(client, transact, state.token, state.end))}>Pin voting supply snapshot</button>}
      {needsWeight && !state.view && <button type="button" onClick={() => void task.run(() => proveERC20Weight(client, transact, state.token, state.end))}>Prove closing ERC-20 supply</button>}
      {!data.proven && data.snapshotHash === zeroHash && <button type="button" disabled={currentBlock >= state.end + 256n} onClick={() => void task.run(async () => {
        await transact({ address: track, abi: packedAbi, functionName: 'pinSnapshot' }); return 'Closing block pinned.';
      })}>Pin closing block</button>}
      {!data.proven && <label>Submit private tally receipt<input type="file" accept=".json,application/json" disabled={data.snapshotHash === zeroHash || data.key === zeroHash || (state.enrollment === false && needsWeight)} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ''; if (file) void task.run(() => tally(file));
      }} /></label>}</fieldset>}
    {proving && <p role="status">Proving your encrypted ballot on this device. Keep this tab open until the ballot is ready.</p>}
    {task.notice}
  </section>;
}
