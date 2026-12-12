import { t } from '../locale.ts';
import { useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import { useAction } from './common.tsx';
import { parseViewReceipt, submitViewReceipt, type ViewPolicy, type ViewReceipt } from './viewWeight.ts';

export function ViewWeightReceipt({ adapter, policy, close, allowBalance, allowSupply, requireSupply, selectHolder }: {
  adapter: Address; policy: ViewPolicy; close: bigint; allowBalance: boolean; allowSupply: boolean; requireSupply: boolean; selectHolder: (who: Address) => void
}) {
  const { client, transact } = useGovernance();
  const task = useAction();
  const [proof, setProof] = useState<ViewReceipt>();
  async function load(file?: File) {
    setProof(undefined);
    if (!file) return;
    if (file.size > 64 * 1024) throw Error(t('View receipt exceeds 64 KiB.', 'O recibo de consulta excede 64 KiB.'));
    const receipt = parseViewReceipt(await file.text());
    setProof(receipt);
    if (!receipt.supply) selectHolder(receipt.holder);
  }
  return <fieldset disabled={task.busy}><legend>{t('ERC-20 view proof', 'Prova de consulta ERC-20')}</legend>
    <p>{t(`Import the prover’s JSON receipt for a holder’s balance at block ${close}.`, `Importe o recibo JSON da prova de saldo de um titular no bloco ${close}.`)}{requireSupply && t(' This track also requires a receipt for total supply.', ' Esta votação também exige o recibo da oferta total.')}</p>
    <label>{t('ERC-20 view receipt', 'Recibo de consulta ERC-20')}<input type="file" accept=".json,application/json" onChange={e => {
      const file = e.target.files?.[0]; e.target.value = ''; void task.run(() => load(file));
    }} /></label>
    {proof && <p>{proof.supply ? t('Total supply', 'Oferta total') : t('Balance of ', 'Saldo de ') + proof.holder}{t(` at block ${proof.height} · ${proof.value} base units`, ` no bloco ${proof.height} · ${proof.value} unidades mínimas`)}</p>}
    <button type="button" disabled={!proof || !(proof.supply ? allowSupply : allowBalance)} onClick={() => {
      if (proof) void task.run(() => submitViewReceipt(client, transact, policy, adapter, close, proof));
    }}>{t('Submit ERC-20 view receipt', 'Enviar recibo de consulta ERC-20')}</button>
    {task.notice}
  </fieldset>;
}
