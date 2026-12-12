import { useState } from 'react';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { same, uniqueAccounts } from '../model.ts';
import { address, field } from './common.tsx';
import { governance } from './contracts.ts';

const maxExceptions = 32; // QuorumExceptions.MAX_ACCOUNTS

export function readQuorumExceptions(form: FormData) {
  const entries = field(form, 'quorumExceptions');
  if (!entries) return [];
  const accounts = entries.split(/[\s,]+/).map(entry => address(entry, 'quorum exception'));
  const unique = uniqueAccounts(accounts);
  if (unique.length > maxExceptions) throw Error(`Enter at most ${maxExceptions} distinct quorum exception addresses.`);
  return unique;
}

export function ExceptionField({ current }: { current?: readonly Address[] }) {
  const live = current?.join('\n') ?? '';
  const [draft, setDraft] = useState<string>();
  return <fieldset><legend>Quorum exceptions</legend>
    <p>These balances have no voting weight, even through delegation. Each track subtracts them from the supply at its closing block.
      Listed accounts can still represent other holders.</p>
    {current && <p>This replaces the entire list for future proposals. Clear the field to remove all exceptions.
      For optimistic ERC-20 tallies covering the full supply, allow time to prove every excluded balance before posting.</p>}
    <label>Excluded accounts<textarea name="quorumExceptions" rows={3} spellCheck={false}
      value={draft ?? live} onChange={e => setDraft(e.target.value === live ? undefined : e.target.value)}
      placeholder="One address per line" /></label>
    <small>Enter up to {maxExceptions} distinct nonzero addresses, separated by commas or whitespace. Duplicates count once.</small>
  </fieldset>;
}

export function ExceptionList({ accounts, label = 'Quorum exceptions' }: { accounts?: readonly Address[]; label?: string }) {
  return <><dt>{label}</dt><dd>{accounts?.length ? accounts.map(a => <div key={a}><code>{a}</code></div>) : 'None'}</dd></>;
}

export function decodeExceptions(democracy: Address, destination: Address, data: Hex) {
  if (!same(democracy, destination)) return;
  try {
    // The ABI decoder compares selector text case-sensitively. The EVM compares bytes.
    const action = decodeFunctionData({ abi: governance, data: data.toLowerCase() as Hex });
    if (action.functionName === 'setQuorumExceptions') return uniqueAccounts(action.args[0]);
  } catch { /* Other self-calls still show their exact calldata. */ }
}

export function ProposedExceptions({ democracy, destination, data }: { democracy: Address; destination: Address; data: Hex }) {
  const accounts = decodeExceptions(democracy, destination, data);
  return accounts && <ExceptionList label="Proposed quorum exceptions" accounts={accounts} />;
}
