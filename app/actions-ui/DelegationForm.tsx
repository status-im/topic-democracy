import { useState } from 'react';
import { parseEventLogs, zeroAddress } from 'viem';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import { delegation } from './contracts.ts';
import { address, field, uint, useAction, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';

export function DelegationForm({ topic }: TopicProps) {
  const { account, addresses, client, transact } = useGovernance();
  const [role, setRole] = useState('approval');
  const [custom, setCustom] = useState('');
  const [mode, setMode] = useState('delegate');
  const [path, setPath] = useState<{ block: bigint; hops: Address[]; end: string }>();
  const [created, setCreated] = useState<Address>();
  const task = useAction();
  const selected = () => role === 'approval' ? topic.approveDelegation : role === 'veto' ? topic.vetoDelegation : address(custom, 'delegation contract');
  async function update(form: FormData) {
    if (!account) throw Error('Connect a wallet to change delegation.');
    const target = mode === 'self' ? account : mode === 'reset' ? zeroAddress : address(field(form, 'delegate'), 'delegate');
    const selectedAddress = selected();
    await client.readContract({ abi: delegation, address: selectedAddress, functionName: 'delegatedTo', args: [account] });
    await transact({ abi: delegation, address: selectedAddress, functionName: 'delegate', args: [target] });
    setPath(undefined);
    return mode === 'reset' ? 'Your choice on this contract was cleared.' : 'Delegation updated.';
  }
  async function lookup(form: FormData) {
    setPath(undefined);
    const selectedAddress = selected();
    let from = address(field(form, 'holder') || account || '', 'holder', true);
    const when = field(form, 'snapshot');
    const latest = await client.getBlock({ blockTag: 'latest' });
    if (latest.number === null || latest.hash === null) throw Error('Cannot verify the block for this delegation trace.');
    const block = when ? uint(when, 'snapshot block') : latest.number;
    if (block > latest.number) throw Error('Choose a block that has already been mined.');
    const snapshot = block === latest.number ? latest : await client.getBlock({ blockNumber: block });
    if (snapshot.hash === null) throw Error('Cannot verify the block for this delegation trace.');
    const hops: Address[] = [from];
    let end = 'Reached the display limit of 32 steps.';
    for (let i = 0; i < 32; i++) {
      const to = await client.readContract({ abi: delegation, address: selectedAddress, functionName: 'delegatedToAt', args: [from, block] });
      hops.push(to);
      if (to.toLowerCase() === from.toLowerCase()) { end = to === zeroAddress ? 'No default delegate.' : 'Self-delegation ends this chain.'; break; }
      if (hops.slice(0, -1).some(a => a.toLowerCase() === to.toLowerCase())) { end = 'This delegation chain contains a cycle.'; break; }
      from = to;
    }
    if ((await client.getBlock({ blockNumber: block })).hash !== snapshot.hash) {
      throw Error('The chain reorganized while tracing delegation. Try again.');
    }
    setPath({ block, hops, end });
  }
  async function create(form: FormData) {
    if (!account) throw Error('Connect a wallet to create a delegation.');
    const parent = address(field(form, 'parent') || zeroAddress, 'parent', true);
    if (parent !== zeroAddress) {
      const snapshot = await client.getBlockNumber();
      await client.readContract({ address: parent, abi: delegation, functionName: 'delegatedToAt', args: [account, snapshot] });
    }
    const controller = address(field(form, 'controller') || account, 'controller');
    const defaultDelegate = address(field(form, 'default') || zeroAddress, 'default delegate', true);
    const receipt = await transact({ address: addresses.DelegationFactory, abi: delegation, functionName: 'createDelegation', args: [parent, controller, defaultDelegate] });
    const logs = parseEventLogs({ abi: delegation, logs: receipt.logs, eventName: 'InstanceCreated' });
    const instance = logs.find(e => e.address.toLowerCase() === addresses.DelegationFactory.toLowerCase())?.args.instance;
    if (instance) { setCreated(instance); setCustom(instance); setRole('custom'); setPath(undefined); }
    return 'Standalone delegation created.';
  }
  return <section className="action-panel">
    <label>Delegation contract<select disabled={task.busy} value={role} onChange={e => { setRole(e.target.value); setPath(undefined); }}>
      <option value="approval">Topic approval</option><option value="veto">Topic veto</option><option value="custom">Custom address</option>
    </select></label>
    {role === 'custom' ? <label>Contract address<input disabled={task.busy} value={custom} onChange={e => { setCustom(e.target.value); setPath(undefined); }} spellCheck={false} /></label> :
      <code>{role === 'approval' ? topic.approveDelegation : topic.vetoDelegation}</code>}
    <form onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => update(data)); }}>
      <fieldset disabled={task.busy}><legend>Your choice</legend>
        <p>Changes apply to every topic that uses this delegation contract.</p>
        <label>Delegation setting<select value={mode} onChange={e => setMode(e.target.value)}>
          <option value="delegate">Delegate to an address</option><option value="reset">Clear my choice on this contract</option><option value="self">End delegation at my address</option>
        </select></label>
        {mode === 'delegate' && <label>Delegate address<input name="delegate" required spellCheck={false} /></label>}
        <WalletPrompt /><button disabled={!account || task.busy}>Update delegation</button>
      </fieldset>
    </form>
    <form onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => lookup(data)); }}>
      <fieldset disabled={task.busy}><legend>Inspect delegation chain</legend>
        <p>The first account that votes represents the holder. At the zero address, new Topic Democracy contracts try defaults from the root down. Check the trace for this contract’s order.</p>
        <label>Token holder<input name="holder" spellCheck={false} placeholder={account || '0x…'} required={!account} /></label>
        <label>Snapshot block<input name="snapshot" inputMode="numeric" placeholder="Latest block" /></label>
        <button>Trace delegation</button>
      </fieldset>
    </form>
    {path && <div><h3>Chain at block {String(path.block)}</h3><ol>{path.hops.map((a, i) => <li key={i}><code>{a}</code></li>)}</ol><p>{path.end}</p></div>}
    <details><summary>Create a standalone delegation</summary><form onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => create(data)); }}>
      <fieldset disabled={task.busy}>
        <label>Parent delegation (optional)<input name="parent" spellCheck={false} /></label>
        <label>Controller<input name="controller" placeholder={account || 'Connected wallet'} spellCheck={false} /></label>
        <label>Default delegate (optional)<input name="default" spellCheck={false} /></label>
        <button disabled={!account || task.busy}>Create delegation</button>
      </fieldset>
    </form></details>
    {task.notice}{created && <p>New delegation <code>{created}</code></p>}
  </section>;
}
