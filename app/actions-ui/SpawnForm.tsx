import { useState } from 'react';
import { isAddress, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { delegation, factory, tokenAbi, unsupportedRead } from './contracts.ts';
import { ERC20WeightSetup, type PreparedAdapter } from './ERC20WeightSetup.tsx';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow } from './proofSnapshot.ts';
import { SpawnPolicyFields, checkReceiptFactory, readDisputePolicy, readSpawnPolicy } from './SpawnPolicyFields.tsx';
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
type Launch = { approval: ReturnType<typeof readTrust>; veto: ReturnType<typeof readTrust>; policy: ReturnType<typeof readPolicy>; token: Address; instance: ReturnType<typeof readSpawnPolicy>; title: string; description: string; cid: string;
  receiptFactory?: { base: Address; controller: Address; verifier: Address; imageId: Hex; enrolled: boolean; dispute?: ReturnType<typeof readDisputePolicy> } };
const controllerAbi = parseAbi(['function controller() view returns (address)']);
async function readControllers(client: PublicClient, launch: Launch, blockNumber?: bigint) {
  const reused = [launch.approval, launch.veto].filter(role => !role.specialize).map(role => role.source);
  return new Map(await Promise.all([...new Set(reused)].map(async source => {
    const controller = await client.readContract({ address: source, abi: controllerAbi, functionName: 'controller', blockNumber }).catch(unsupportedRead);
    return [source, controller] as const;
  })));
}
type Review = Launch & { controllers: Awaited<ReturnType<typeof readControllers>> };
function relationship(role: Launch['approval'], controllers: Review['controllers']) {
  if (!role.specialize) {
    const controller = controllers.get(role.source);
    const authority = !controller ? 'Controller unavailable.' : controller === zeroAddress ? 'No controller is set.' : `Current controller: ${controller}.`;
    return `Reuse ${role.source} directly. ${authority}`;
  }
  const source = role.source === zeroAddress ? 'Start a new trust network.' : `Inherit from ${role.source}.`;
  return `${source} The new democracy controls the local default${role.defaultDelegate === zeroAddress ? '.' : ' set to ' + role.defaultDelegate + '.'}`;
}
const coverageAbi = parseAbi(['function base() view returns (address)', 'function pinnedSource() view returns (address)']);
export function SpawnForm({ democracy, topic }: TopicProps) {
  const { account, addresses, chainId, client, storage, tallyImageId, topics, transact } = useGovernance();
  const task = useAction();
  const { token: parentToken, error: tokenError } = useVotingToken(democracy.address);
  const [assetMode, setAssetMode] = useState('parent');
  const [separateBond, setSeparateBond] = useState(false);
  const [customToken, setCustomToken] = useState('');
  const [erc20Adapter, setERC20Adapter] = useState<PreparedAdapter>();
  const weightSource = assetMode === 'erc20' ? erc20Adapter?.adapter : assetMode === 'native' ? addresses.NativeETHWeight : assetMode === 'parent' ? parentToken : customToken;
  const nativeETH = !!addresses.NativeETHWeight && weightSource?.toLowerCase() === addresses.NativeETHWeight.toLowerCase();
  const source = weightSource && isAddress(weightSource) && weightSource.toLowerCase() !== zeroAddress ? weightSource : undefined;
  const inheritedLayout = useERC20Weight(assetMode === 'erc20' ? undefined : source);
  const layout = assetMode === 'erc20' ? erc20Adapter?.layout : inheritedLayout;
  const allowComplete = assetMode === 'erc20' && !!erc20Adapter?.allowComplete;
  const [review, setReview] = useState<Review>();
  const [created, setCreated] = useState<Address>();
  async function prepare(data: FormData) {
    setReview(undefined); setCreated(undefined);
    if (assetMode === 'erc20' && !erc20Adapter) throw Error('Find or deploy the ERC-20 adapter before reviewing the democracy.');
    const launch: Launch = { approval: readTrust(data, 'approval'), veto: readTrust(data, 'veto'), policy: readPolicy(data),
      token: address(weightSource ?? '', 'voting weight source'), instance: readSpawnPolicy(data), title: field(data, 'title'), description: field(data, 'description'), cid: field(data, 'cid') };
    const at = await client.getBlockNumber({ cacheTime: 0 });
    const selectedFactory = launch.instance.proposalFactory === zeroAddress ? addresses.ProposalFactory : launch.instance.proposalFactory;
    await checkClaimWindow(client, launch.token, selectedFactory, launch.policy.tabulationDelay, at);
    const factoryMode = field(data, 'tallyFactory');
    if (factoryMode === 'receipt' || factoryMode === 'whole' || factoryMode === 'optimistic') {
      const dispute = factoryMode === 'optimistic' ? readDisputePolicy(data) : undefined;
      const enrolled = factoryMode === 'receipt' || (factoryMode === 'optimistic' && field(data, 'optimisticElectorate') === 'enrolled');
      if (!enrolled && !allowComplete && !(dispute && launch.token.toLowerCase() === addresses.MiniMeToken.toLowerCase())) throw Error('Select a reviewed conserving voting source with snapshot supply.');
      const hasVerifier = addresses.TallyVerifier && tallyImageId;
      if (enrolled && !hasVerifier) throw Error('The deployment manifest has no enrolled tally verifier or program.');
      const settings = { source: launch.token, enrolled, verifier: hasVerifier ? addresses.TallyVerifier! : zeroAddress, imageId: hasVerifier ? tallyImageId : zeroHash, dispute };
      const model = address(field(data, 'receiptModel'), 'proposal implementation');
      const checked = await checkReceiptFactory(client, launch.instance.proposalFactory, settings, model, at);
      launch.receiptFactory = { ...checked, ...settings };
    }
    if (launch.instance.proposalFactory.toLowerCase() === addresses.PackedProposalFactory?.toLowerCase()) {
      const implementation = await client.readContract({ address: launch.instance.proposalFactory, abi: coverageAbi, functionName: 'base', blockNumber: at });
      const source = await client.readContract({ address: implementation, abi: coverageAbi, functionName: 'pinnedSource', blockNumber: at });
      if (launch.token.toLowerCase() !== source.toLowerCase()) {
        throw Error(`The whole-supply tally factory covers voting source ${source}. Select the enrolled tally or the claims factory for this asset.`);
      }
    }
    const trustReads = [...new Set([launch.approval.source, launch.veto.source])].filter(src => src !== zeroAddress).flatMap(src => [
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedTo', args: [account ?? zeroAddress], blockNumber: at }),
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedToAt', args: [account ?? zeroAddress, at], blockNumber: at })
    ]);
    const [controllers] = await Promise.all([readControllers(client, launch, at), ...trustReads,
      client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'balanceOfAt', args: [account ?? zeroAddress, at], blockNumber: at }),
      (launch.policy.quorum !== 2 || launch.receiptFactory?.enrolled === false) && client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at }),
      launch.policy.stake !== '0' && client.readContract({ address: launch.instance.bondAsset === zeroAddress ? launch.token : launch.instance.bondAsset, abi: tokenAbi, functionName: 'allowance', args: [account ?? zeroAddress, democracy.address], blockNumber: at })
    ]);
    setReview({ ...launch, controllers });
  }
  async function submit(r: Review) {
    const customPolicy = r.instance.bondAsset !== zeroAddress || r.instance.proposalFactory !== zeroAddress;
    const manifest = await publishOrImport(storage, { version: 1, kind: 'democracy', title: r.title, description: r.description, chainId,
      context: { parent: democracy.address, parentTopic: topic.id, token: r.token, approval: r.approval, veto: r.veto, policy: r.policy, ...(customPolicy ? r.instance : {}) } }, r.cid);
    if (r.receiptFactory) {
      const { base, controller } = r.receiptFactory;
      const current = await checkReceiptFactory(client, r.instance.proposalFactory, { source: r.token, ...r.receiptFactory }, base);
      if (controller !== current.controller) throw Error('Factory control changed. Review the updated launch before submitting.');
    }
    const controllers = await readControllers(client, r);
    for (const [source, controller] of r.controllers) {
      if (controllers.get(source) !== controller) throw Error('Delegation control changed. Review the updated launch before submitting.');
    }
    const p = r.policy;
    const args = [
      democracy.address, topic.id, r.token, r.approval, r.veto, BigInt(p.stake), p.quorum,
      [BigInt(p.startDelay), BigInt(p.votingDelay), BigInt(p.tabulationDelay)], manifest.digest
    ];
    const receipt = await transact({ address: addresses.DemocracyFactory, abi: factory, functionName: customPolicy ? 'spawnWithPolicy' : 'spawn', args: customPolicy ? [...args, r.instance] : args });
    const event = parseEventLogs({ abi: factory, logs: receipt.logs, eventName: 'DemocracySpawned' }).find(e => e.address.toLowerCase() === addresses.DemocracyFactory.toLowerCase());
    setCreated(event?.args.democracy); setReview(undefined);
    return 'Sub-democracy created.';
  }
  return <section className="action-panel"><p>Launch an independent democracy from {democracy.title} / {topic.title}.</p>
    <form onChange={() => { setReview(undefined); setCreated(undefined); }} onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset disabled={task.busy}>
        <MetadataFields noun="Democracy" />
        <label>Voting asset<select value={assetMode} onChange={e => { setAssetMode(e.target.value); setERC20Adapter(undefined); }}>
          <option value="parent">Use the parent democracy’s voting asset</option>
          {addresses.NativeETHWeight && <option value="native">Native ETH</option>}
          {addresses.ERC20StorageWeightFactory && <option value="erc20">Regular ERC-20</option>}
          <option value="custom">Use another snapshot contract</option>
        </select></label>
        {assetMode === 'custom' && <label>Snapshot voting token<input value={customToken} onChange={e => setCustomToken(e.target.value)} required spellCheck={false} /></label>}
        {assetMode === 'erc20' && addresses.ERC20StorageWeightFactory && <ERC20WeightSetup factory={addresses.ERC20StorageWeightFactory} onSelect={adapter => { setERC20Adapter(adapter); setReview(undefined); setCreated(undefined); }} />}
        {nativeETH && <p>Wallet ETH at each track’s closing block determines voting weight. Native ETH uses simple majority.</p>}
        {tokenError && <p role="alert">{tokenError}</p>}
        <TrustSelector role="approval" topic={topic} topics={topics} /><TrustSelector role="veto" topic={topic} topics={topics} />
        <SpawnPolicyFields separateBond={separateBond} setSeparateBond={setSeparateBond} tallyFactory={addresses.PackedProposalFactory} enrolledFactory={addresses.EnrolledProposalFactory} source={source} allowComplete={allowComplete} />
        <PeriodFields topic={topic} nativeETH={nativeETH} proofWeight={assetMode === 'erc20' || !!layout} separateBond={separateBond} /><button type="submit">Review sub-democracy</button>
      </fieldset>
    </form>
    {review && <div className="review"><h3>Launch review</h3><dl>
      <dt>Voting asset</dt><dd>{nativeETH && 'Native ETH · '}{review.token}</dd><dt>Approval</dt><dd>{relationship(review.approval, review.controllers)}</dd><dt>Veto</dt><dd>{relationship(review.veto, review.controllers)}</dd>
      {layout && <><dt>Underlying ERC-20</dt><dd>{layout.asset}</dd></>}
      {layout && 'verifier' in layout && <><dt>ERC-20 view verifier</dt><dd>{layout.verifier}</dd><dt>ERC-20 view program</dt><dd>{layout.imageId}</dd></>}
      <dt>Stake</dt><dd>{review.policy.stake} base units{review.instance.bondAsset !== zeroAddress && ` of ${review.instance.bondAsset}`}</dd>
      {review.instance.proposalFactory !== zeroAddress && <><dt>Proposal factory</dt><dd>{review.instance.proposalFactory}</dd></>}
      {review.receiptFactory && <><dt>Electorate</dt><dd>{review.receiptFactory.enrolled ? 'Enrolled holders' : 'All token holders at the closing block'}</dd>
        <dt>Factory controller</dt><dd>{review.receiptFactory.controller}</dd>
        {review.receiptFactory.verifier !== zeroAddress ? <><dt>Tally verifier</dt><dd>{review.receiptFactory.verifier}</dd><dt>Tally program</dt><dd>{review.receiptFactory.imageId}</dd></> :
          <><dt>Tally method</dt><dd>On-chain recount</dd></>}</>}
      {review.receiptFactory?.dispute && <><dt>Dispute collateral</dt><dd>{review.receiptFactory.dispute.collateral === zeroAddress ? 'Native currency' : review.receiptFactory.dispute.collateral}</dd>
        <dt>Assertion / challenge bonds (base units)</dt><dd>{String(review.receiptFactory.dispute.assertionBond)} / {String(review.receiptFactory.dispute.challengeBond)}</dd>
        <dt>Challenge / response windows (blocks)</dt><dd>{String(review.receiptFactory.dispute.reviewBlocks)} / {String(review.receiptFactory.dispute.responseBlocks)}</dd>
        <dt>Dispute treasury</dt><dd>{review.receiptFactory.dispute.treasury}</dd></>}
    </dl><WalletPrompt /><button type="button" disabled={task.busy || !account} onClick={() => void task.run(() => submit(review))}>Create sub-democracy</button></div>}
    {task.notice}{created && <a href={'#/democracy/' + created}>Open sub-democracy</a>}
  </section>;
}
