import { useState } from 'react';
import { parseEventLogs, zeroAddress } from 'viem';
import type { Address } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { delegation, factory, tokenAbi } from './contracts.ts';
import { address, field, MetadataFields, PeriodFields, publishOrImport, readPolicy, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';

function TrustSelector({ role, topic, topics }: { role: 'approval' | 'veto'; topic: TopicItem; topics: TopicItem[] | readonly TopicItem[] }) {
  const { democracies } = useGovernance();
  const [mode, setMode] = useState('reuse');
  const [source, setSource] = useState(topic.democracy + '/' + topic.id + '/' + role);
  const options = topics.flatMap(item => {
    const community = democracies.find(d => d.address.toLowerCase() === item.democracy.toLowerCase());
    const label = `${community?.title ?? item.democracy} / ${item.title}`;
    const id = item.democracy + '/' + item.id + '/';
    return [
      { id: id + 'approval', value: item.approveDelegation, title: `${label} · approval` },
      { id: id + 'veto', value: item.vetoDelegation, title: `${label} · veto` }
    ];
  });
  const selected = options.find(item => item.id === source)?.value ?? source;
  return <fieldset><legend>{role === 'approval' ? 'Approval delegation' : 'Veto delegation'}</legend>
    <label>Trust relationship<select name={role + 'Mode'} value={mode} onChange={e => { setMode(e.target.value); if (source === 'fresh') setSource('custom'); }}>
      <option value="reuse">Reuse the selected delegation</option><option value="specialize">Create a specialized delegation</option>
    </select></label>
    <input type="hidden" name={role + 'Source'} value={selected} />
    <label>Delegation source<select value={source} onChange={e => setSource(e.target.value)}>
      {options.map(o => <option key={o.id} value={o.id}>{o.title} · {o.value.slice(0, 10)}</option>)}
      <option value="custom">Enter contract address</option>
      {mode === 'specialize' && <option value="fresh">Start without a parent delegation</option>}
    </select></label>
    {source === 'custom' && <label>Source contract address<input name={role + 'Custom'} required spellCheck={false} /></label>}
    {mode === 'specialize' && <label>Default delegate (optional)<input name={role + 'Default'} spellCheck={false} placeholder="Inherit the parent’s default" /></label>}
  </fieldset>;
}
function readTrust(data: FormData, role: string) {
  const source = field(data, role + 'Source');
  return {
    source: source === 'fresh' ? zeroAddress : address(source === 'custom' ? field(data, role + 'Custom') : source, 'delegation'),
    specialize: field(data, role + 'Mode') === 'specialize',
    defaultDelegate: address(field(data, role + 'Default') || zeroAddress, 'default delegate', true)
  };
}
type Launch = { approval: ReturnType<typeof readTrust>; veto: ReturnType<typeof readTrust>; policy: ReturnType<typeof readPolicy>; token: Address; title: string; description: string; cid: string };
function relationship(role: Launch['approval']) {
  if (!role.specialize) return `Reuse ${role.source} directly. Its current controller retains authority.`;
  const source = role.source === zeroAddress ? 'Start a new trust network.' : `Inherit from ${role.source}.`;
  return `${source} The new democracy controls the local default${role.defaultDelegate === zeroAddress ? '.' : ' set to ' + role.defaultDelegate + '.'}`;
}
export function SpawnForm({ democracy, topic }: TopicProps) {
  const { account, addresses, chainId, client, storage, topics, transact } = useGovernance();
  const task = useAction();
  const { token: parentToken, error: tokenError } = useVotingToken(democracy.address);
  const [assetMode, setAssetMode] = useState('parent');
  const [customToken, setCustomToken] = useState('');
  const weightSource = assetMode === 'native' ? addresses.NativeETHWeight : assetMode === 'parent' ? parentToken : customToken;
  const nativeETH = !!addresses.NativeETHWeight && weightSource?.toLowerCase() === addresses.NativeETHWeight.toLowerCase();
  const [review, setReview] = useState<Launch>();
  const [created, setCreated] = useState<Address>();
  async function prepare(data: FormData) {
    setReview(undefined); setCreated(undefined);
    const launch = { approval: readTrust(data, 'approval'), veto: readTrust(data, 'veto'), policy: readPolicy(data),
      token: address(weightSource ?? '', 'voting weight source'), title: field(data, 'title'), description: field(data, 'description'), cid: field(data, 'cid') };
    const at = await client.getBlockNumber();
    const trustReads = [...new Set([launch.approval.source, launch.veto.source])].filter(src => src !== zeroAddress).flatMap(src => [
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedTo', args: [account ?? zeroAddress] }),
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedToAt', args: [account ?? zeroAddress, at] })
    ]);
    await Promise.all([...trustReads,
      client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'balanceOfAt', args: [account ?? zeroAddress, at], blockNumber: at }),
      launch.policy.quorum !== 2 && client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at }),
      launch.policy.stake !== '0' && client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'allowance', args: [account ?? zeroAddress, democracy.address], blockNumber: at })
    ]);
    setReview(launch);
  }
  async function submit(r: Launch) {
    const manifest = await publishOrImport(storage, { version: 1, kind: 'democracy', title: r.title, description: r.description, chainId,
      context: { parent: democracy.address, parentTopic: topic.id, token: r.token, approval: r.approval, veto: r.veto, policy: r.policy } }, r.cid);
    const p = r.policy;
    const receipt = await transact({ address: addresses.DemocracyFactory, abi: factory, functionName: 'spawn', args: [
      democracy.address, topic.id, r.token, r.approval, r.veto, BigInt(p.stake), p.quorum,
      [BigInt(p.startDelay), BigInt(p.votingDelay), BigInt(p.tabulationDelay)], manifest.digest
    ] });
    const event = parseEventLogs({ abi: factory, logs: receipt.logs, eventName: 'DemocracySpawned' }).find(e => e.address.toLowerCase() === addresses.DemocracyFactory.toLowerCase());
    setCreated(event?.args.democracy); setReview(undefined);
    return 'Sub-democracy created.';
  }
  return <section className="action-panel"><p>Launch an independent democracy from {democracy.title} / {topic.title}.</p>
    <form onChange={() => { setReview(undefined); setCreated(undefined); }} onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset disabled={task.busy}>
        <MetadataFields noun="Democracy" />
        <label>Voting asset<select value={assetMode} onChange={e => setAssetMode(e.target.value)}>
          <option value="parent">Use the parent democracy’s voting asset</option>
          {addresses.NativeETHWeight && <option value="native">Native ETH</option>}
          <option value="custom">Use another snapshot contract</option>
        </select></label>
        {assetMode === 'custom' && <label>Snapshot voting token<input value={customToken} onChange={e => setCustomToken(e.target.value)} required spellCheck={false} /></label>}
        {nativeETH && <p>Wallet ETH at each track’s closing block determines voting weight. Native ETH uses simple majority and a zero proposal bond.</p>}
        {tokenError && <p role="alert">{tokenError}</p>}
        <TrustSelector role="approval" topic={topic} topics={topics} /><TrustSelector role="veto" topic={topic} topics={topics} />
        <PeriodFields topic={topic} nativeETH={nativeETH} /><button type="submit">Review sub-democracy</button>
      </fieldset>
    </form>
    {review && <div className="review"><h3>Launch review</h3><dl>
      <dt>Voting asset</dt><dd>{nativeETH && 'Native ETH · '}{review.token}</dd><dt>Approval</dt><dd>{relationship(review.approval)}</dd><dt>Veto</dt><dd>{relationship(review.veto)}</dd>
      <dt>Stake</dt><dd>{review.policy.stake} base units</dd>
    </dl><WalletPrompt /><button type="button" disabled={task.busy || !account} onClick={() => void task.run(() => submit(review))}>Create sub-democracy</button></div>}
    {task.notice}{created && <a href={'#/democracy/' + created}>Open sub-democracy</a>}
  </section>;
}
