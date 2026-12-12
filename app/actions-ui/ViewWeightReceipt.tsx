import { useState } from 'react';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import { useAction } from './common.tsx';
import { parseViewReceipt, submitViewReceipt, type ViewPolicy, type ViewReceipt } from './viewWeight.ts';

export function useViewReceipt(account?: Address) {
  const task = useAction(account);
  const [proof, setProof] = useState<ViewReceipt>();
  return { task, proof, setProof };
}

export function ViewWeightReceipt({ receipt, adapter, policy, close, allowBalance, allowSupply, requireSupply, selectHolder }: {
  receipt: ReturnType<typeof useViewReceipt>;
  adapter: Address; policy: ViewPolicy; close: bigint; allowBalance: boolean; allowSupply: boolean; requireSupply: boolean; selectHolder: (who: Address) => void
}) {
  const { client, transact } = useGovernance();
  const { task, proof, setProof } = receipt;
  async function load(file?: File) {
    setProof(undefined);
    if (!file) return;
    if (file.size > 64 * 1024) throw Error('View receipt exceeds 64 KiB.');
    const receipt = parseViewReceipt(await file.text());
    setProof(receipt);
    if (!receipt.supply) selectHolder(receipt.holder);
  }
  return <fieldset disabled={task.busy}><legend>ERC-20 view proof</legend>
    <p>Import the prover’s JSON receipt for a holder’s balance at block {String(close)}.{requireSupply && ' This track also requires a receipt for total supply.'}</p>
    <label>ERC-20 view receipt<input type="file" accept=".json,application/json" onChange={e => {
      const file = e.target.files?.[0]; e.target.value = ''; void task.run(() => load(file));
    }} /></label>
    {proof && <p>{proof.supply ? 'Total supply' : 'Balance of ' + proof.holder} at block {String(proof.height)} · {String(proof.value)} base units</p>}
    <button type="button" disabled={!proof || !(proof.supply ? allowSupply : allowBalance)} onClick={() => {
      if (proof) void task.run(() => submitViewReceipt(client, transact, policy, adapter, close, proof));
    }}>Submit ERC-20 view receipt</button>
    {task.notice}
  </fieldset>;
}
