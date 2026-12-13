import { useEffect, useState } from 'react';
import { getAddress, isAddress, isHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { DemocracyItem, TopicItem } from '../model.ts';
import type { Manifest, createManifestStore } from '../../storage/manifest.ts';
import { governance } from './contracts.ts';

export type TopicProps = { democracy: DemocracyItem; topic: TopicItem };
export type ManifestStore = ReturnType<typeof createManifestStore>;
export function field(values: FormData, key: string) {
  return String(values.get(key) ?? '').trim();
}
export function address(value: string, label: string, allowZero = false): Address {
  if (!isAddress(value) || (!allowZero && getAddress(value) === zeroAddress)) throw Error(`Enter a valid ${label} address.`);
  return getAddress(value);
}
export function uint(value: string, label: string, min = 0n) {
  if (!/^\d+$/.test(value) || BigInt(value) < min || BigInt(value) >= 2n ** 256n) throw Error(`Enter a whole number of at least ${min} for ${label}.`);
  return BigInt(value);
}
export function hex(value: string, label: string, bytes?: number): Hex {
  if (!isHex(value) || value.length % 2 || (bytes !== undefined && value.length !== bytes * 2 + 2)) throw Error(`Enter valid ${label} in 0x-prefixed hexadecimal.`);
  return value;
}
export function explain(error: unknown) {
  if (error instanceof Error) return ('shortMessage' in error ? String(error.shortMessage) : error.message);
  return String(error);
}
export function useVotingToken(democracy: Address) {
  const { client, currentBlockHash } = useGovernance();
  const [token, setToken] = useState<Address>();
  const [error, setError] = useState('');
  useEffect(() => { setToken(undefined); setError(''); }, [client, democracy]);
  useEffect(() => {
    let active = true;
    client.readContract({ address: democracy, abi: governance, functionName: 'token' })
      .then(value => { if (active) { setToken(value); setError(''); } }, err => { if (active) setError(explain(err)); });
    return () => { active = false; };
  }, [client, democracy, currentBlockHash]);
  return { token, error };
}
type FeedbackScope = 'account' | 'chain';
export type ActionTask = ReturnType<typeof useAction>;
export function useAction(account?: Address) {
  const { chainRevision } = useGovernance();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ scope: FeedbackScope; account?: Address; chainRevision: number; error?: string; message?: string }>();
  async function run(action: () => Promise<string | void>, scope: FeedbackScope = 'account') {
    if (busy) return;
    const context = { scope, account, chainRevision };
    setBusy(true); setFeedback(undefined);
    try { setFeedback({ ...context, message: await action() || '' }); }
    catch (e) { setFeedback({ ...context, error: explain(e) }); }
    finally { setBusy(false); }
  }
  // Wallet-independent actions share the lock, but their feedback survives an account change.
  const current = feedback && feedback.chainRevision === chainRevision && (feedback.scope === 'chain' || feedback.account === account);
  const { error, message } = current ? feedback : {};
  return { busy, run, notice: <>{error && <p role="alert" className="error">{error}</p>}{message && <p role="status">{message}</p>}</> };
}
export function WalletPrompt() {
  const { account, connect } = useGovernance();
  const task = useAction();
  if (account) return null;
  return <div><button type="button" onClick={() => void task.run(connect)} disabled={task.busy}>Connect wallet</button>{task.notice}</div>;
}
export function MetadataFields({ noun }: { noun: string }) {
  return <>
    <label>{noun} name<input name="title" required maxLength={160} autoComplete="off" /></label>
    <label>Description<textarea name="description" rows={3} maxLength={4000} /></label>
    <details><summary>Use a pinned manifest</summary>
      <label>IPFS CID<input name="cid" autoComplete="off" spellCheck={false} /></label>
      <small>Enter the CID of a manifest matching these settings to use an existing publication.</small>
    </details>
  </>;
}
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)]));
  return value;
}
function comparableField(manifest: Manifest, key: keyof Manifest) {
  // Normalize only the validated ABI words for comparison. The CID covers the original bytes.
  const { action } = manifest;
  const value = key === 'action' && action?.values
    ? { ...action, values: action.values.map(word => word.toLowerCase()) }
    : manifest[key];
  return JSON.stringify(ordered(value));
}
export async function publishOrImport(storage: ManifestStore, manifest: Manifest, cid: string) {
  if (!cid) return storage.publish(manifest);
  const imported = await storage.importCid(cid);
  for (const key of Object.keys(manifest) as (keyof Manifest)[]) {
    if (comparableField(imported.manifest, key) !== comparableField(manifest, key)) {
      throw Error(`Pinned manifest differs from the form in “${key}”.`);
    }
  }
  return imported;
}
export function PeriodFields({ topic, nativeETH = false, proofWeight = false, separateBond = false }:
  { topic: TopicItem; nativeETH?: boolean; proofWeight?: boolean; separateBond?: boolean }) {
  const zeroStake = (nativeETH || proofWeight) && !separateBond;
  return <div className="form-grid">
    <label>Stake in base units<input key={String(zeroStake)} name="stake" defaultValue={zeroStake ? '0' : String(topic.stake)} inputMode="numeric" readOnly={zeroStake} required /></label>
    <label>Quorum<select key={String(nativeETH)} name="quorum" defaultValue={nativeETH ? 2 : topic.quorum}>
      {!nativeETH && <><option value="0">Qualified · over 60% of supply</option><option value="1">Absolute · over 50% of supply</option></>}
      <option value="2">Simple majority</option>
    </select></label>
    <label>Start delay (blocks)<input name="startDelay" defaultValue={String(topic.startDelay)} required inputMode="numeric" /></label>
    <label>Voting period (blocks)<input name="votingDelay" defaultValue={String(topic.votingDelay)} required inputMode="numeric" /></label>
    <label>Tabulation period (blocks)<input name="tabulationDelay" defaultValue={String(topic.tabulationDelay)} required inputMode="numeric" /></label>
  </div>;
}
export function readPolicy(form: FormData) {
  return {
    stake: uint(field(form, 'stake'), 'stake').toString(),
    quorum: Number(uint(field(form, 'quorum'), 'quorum')),
    startDelay: uint(field(form, 'startDelay'), 'start delay').toString(),
    votingDelay: uint(field(form, 'votingDelay'), 'voting period', 1n).toString(),
    tabulationDelay: uint(field(form, 'tabulationDelay'), 'tabulation period').toString()
  };
}
