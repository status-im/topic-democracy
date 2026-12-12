import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { getAddress, isAddress, isHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { DemocracyItem, TopicItem } from '../model.ts';
import type { Manifest, createManifestStore } from '../../storage/manifest.ts';
import { WalletButton } from '../Wallet.tsx';
import { t } from '../locale.ts';
import { governance } from './contracts.ts';

export type TopicProps = { democracy: DemocracyItem; topic: TopicItem };
export type ManifestStore = ReturnType<typeof createManifestStore>;
export function field(values: FormData, key: string) {
  return String(values.get(key) ?? '').trim();
}
export function address(value: string, label: string, allowZero = false): Address {
  if (!isAddress(value) || (!allowZero && getAddress(value) === zeroAddress)) throw Error(t(`Enter a valid ${label} address.`, `Digite um endereço válido ${label}.`));
  return getAddress(value);
}
export function uint(value: string, label: string, min = 0n) {
  if (!/^\d+$/.test(value) || BigInt(value) < min || BigInt(value) >= 2n ** 256n) throw Error(t(`Enter a whole number of at least ${min} for ${label}.`, `Informe um número inteiro de pelo menos ${min} para ${label}.`));
  return BigInt(value);
}
export function hex(value: string, label: string, bytes?: number): Hex {
  if (!isHex(value) || value.length % 2 || (bytes !== undefined && value.length !== bytes * 2 + 2)) {
    if (bytes !== undefined) throw Error(t(`Enter ${label} as 0x followed by ${bytes * 2} hexadecimal digits.`,
      `Informe ${label} com o prefixo 0x seguido de ${bytes * 2} dígitos hexadecimais.`));
    throw Error(t(`Enter valid ${label} in 0x-prefixed hexadecimal.`, `Informe ${label} em formato hexadecimal com o prefixo 0x.`));
  }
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
export const PendingActions = createContext<Dispatch<SetStateAction<number>> | undefined>(undefined);
export function useAction({ focusError = false, resultScope, signal }: {
  focusError?: boolean; resultScope?: string; signal?: AbortSignal;
} = {}) {
  const setPending = useContext(PendingActions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string }>();
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!focusError || !error) return;
    alert.current?.focus({ preventScroll: true });
    alert.current?.scrollIntoView({ block: 'center' });
  }, [error, focusError]);
  const [result, setResult] = useState<{ message: string; scope?: string }>();
  function clearNotice() { setError(undefined); setResult(undefined); }
  async function run(action: () => Promise<string | void>) {
    if (busy || signal?.aborted) return;
    // Discarded private forms no longer own the track selector, even when
    // a wallet or a local prover is still completing its request.
    const release = () => setPending?.(n => n - 1);
    setPending?.(n => n + 1);
    signal?.addEventListener('abort', release, { once: true });
    setBusy(true); clearNotice();
    try {
      const message = await action();
      if (message) setResult({ message, scope: resultScope });
    } catch (e) { setError({ message: explain(e) }); }
    finally {
      signal?.removeEventListener('abort', release);
      if (!signal?.aborted) release();
      setBusy(false);
    }
  }
  return { busy, run, clearNotice, notice: <>
    {busy && <p role="status" className="pending">{t('Processing…', 'Processando…')}</p>}
    {error && <p role="alert" className="error" ref={alert} tabIndex={focusError ? -1 : undefined}>{error.message}</p>}
    {result && result.scope === resultScope && <p role="status">{result.message}</p>}
  </> };
}
export function WalletPrompt() {
  const { account } = useGovernance();
  return account ? null : <WalletButton/>;
}
export function MetadataFields({ noun }: { noun: string }) {
  return <>
    <label>{t(noun + ' name', noun === 'Democracy' ? 'Nome da democracia' : 'Nome da proposta')}<input name="title" required maxLength={160} autoComplete="off" /></label>
    <label>{t('Description', 'Descrição')}<textarea name="description" rows={3} maxLength={4000} /></label>
    <details><summary>{t('Use a pinned manifest', 'Usar um manifesto publicado')}</summary>
      <label>{t('IPFS CID', 'CID do IPFS')}<input name="cid" autoComplete="off" spellCheck={false} /></label>
      <small>{t('Enter the CID of a manifest matching these settings to use an existing publication.', 'Informe o CID de um manifesto já publicado que corresponda aos dados deste formulário.')}</small>
    </details>
  </>;
}
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)]));
  return value;
}
export async function publishOrImport(storage: ManifestStore, manifest: Manifest, cid: string) {
  if (!cid) return storage.publish(manifest);
  const imported = await storage.importCid(cid);
  for (const key of Object.keys(manifest) as (keyof Manifest)[]) {
    if (JSON.stringify(ordered(imported.manifest[key])) !== JSON.stringify(ordered(manifest[key]))) {
      throw Error(t(`Pinned manifest differs from the form in “${key}”.`, `O manifesto publicado difere do formulário no campo “${key}”.`));
    }
  }
  return imported;
}
export function PeriodFields({ topic, nativeETH = false, proofWeight = false, separateBond = false }:
  { topic: TopicItem; nativeETH?: boolean; proofWeight?: boolean; separateBond?: boolean }) {
  const zeroStake = (nativeETH || proofWeight) && !separateBond;
  return <div className="form-grid">
    <label>{t('Stake in base units', 'Garantia em unidades mínimas')}<input key={String(zeroStake)} name="stake" defaultValue={zeroStake ? '0' : String(topic.stake)} inputMode="numeric" readOnly={zeroStake} required /></label>
    <label>{t('Quorum', 'Quórum')}<select key={String(nativeETH)} name="quorum" defaultValue={nativeETH ? 2 : topic.quorum}>
      {!nativeETH && <><option value="0">{t('Qualified · over 60% of supply', 'Qualificada · mais de 60% da oferta')}</option><option value="1">{t('Absolute · over 50% of supply', 'Absoluta · mais de 50% da oferta')}</option></>}
      <option value="2">{t('Simple majority', 'Maioria simples')}</option>
    </select></label>
    <label>{t('Start delay (blocks)', 'Prazo até o início (blocos)')}<input name="startDelay" defaultValue={String(topic.startDelay)} required inputMode="numeric" /></label>
    <label>{t('Voting period (blocks)', 'Período de votação (blocos)')}<input name="votingDelay" defaultValue={String(topic.votingDelay)} required inputMode="numeric" /></label>
    <label>{t('Tabulation period (blocks)', 'Período de apuração (blocos)')}<input name="tabulationDelay" defaultValue={String(topic.tabulationDelay)} required inputMode="numeric" /></label>
  </div>;
}
export function readPolicy(form: FormData) {
  return {
    stake: uint(field(form, 'stake'), t('stake', 'a garantia')).toString(),
    quorum: Number(uint(field(form, 'quorum'), t('quorum', 'o quórum'))),
    startDelay: uint(field(form, 'startDelay'), t('start delay', 'o prazo até o início')).toString(),
    votingDelay: uint(field(form, 'votingDelay'), t('voting period', 'o período de votação'), 1n).toString(),
    tabulationDelay: uint(field(form, 'tabulationDelay'), t('tabulation period', 'o período de apuração')).toString()
  };
}
