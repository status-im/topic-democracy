import { useEffect, useState } from 'react';
import { isAddress, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import type { Address, PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { delegation, factory, tokenAbi, unsupportedRead } from './contracts.ts';
import { ERC20WeightSetup, type PreparedAdapter } from './ERC20WeightSetup.tsx';
import { mainnetWETH9CodeHash } from './erc20Proof.ts';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow } from './proofSnapshot.ts';
import { SpawnPolicyFields, parseDisputePolicy, readSpawnPolicy } from './SpawnPolicyFields.tsx';
import { readFactory, sameDispute, sameSettings } from './spawnFactory.ts';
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
type Launch = { approval: ReturnType<typeof readTrust>; veto: ReturnType<typeof readTrust>; policy: ReturnType<typeof readPolicy>; token: Address;
  instance: ReturnType<typeof readSpawnPolicy>['instance']; title: string; description: string; cid: string };
const coverageAbi = parseAbi(['function parentToken() view returns(address)']);
const controllerAbi = parseAbi(['function controller() view returns (address)']);
async function readControllers(client: PublicClient, launch: Launch, blockNumber?: bigint) {
  const reused = [launch.approval, launch.veto].filter(role => !role.specialize).map(role => role.source);
  return new Map(await Promise.all([...new Set(reused)].map(async source => {
    const controller = await client.readContract({ address: source, abi: controllerAbi, functionName: 'controller', blockNumber }).catch(unsupportedRead);
    return [source, controller] as const;
  })));
}
type Review = Launch & { controllers: Awaited<ReturnType<typeof readControllers>>; ballot: Awaited<ReturnType<typeof readFactory>> };
function relationship(role: Launch['approval'], controllers: Review['controllers']) {
  if (!role.specialize) {
    const controller = controllers.get(role.source);
    const authority = !controller ? 'Controller unavailable.' : controller === zeroAddress ? 'No controller is set.' : `Current controller: ${controller}.`;
    return `Reuse ${role.source} directly. ${authority}`;
  }
  const source = role.source === zeroAddress ? 'Start a new trust network.' : `Inherit from ${role.source}.`;
  return `${source} The new democracy controls the local default${role.defaultDelegate === zeroAddress ? '.' : ' set to ' + role.defaultDelegate + '.'}`;
}
export function SpawnForm({ democracy, topic }: TopicProps) {
  const { account, addresses, chainId, client, storage, tallyImageId, privateAdmissionImageId, privateTallyImageId, privateBatchImageId, topics, transact } = useGovernance();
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
  const [completeSource, setCompleteSource] = useState<Address>();
  useEffect(() => {
    let active = true;
    setCompleteSource(undefined);
    if (assetMode !== 'erc20' && source && (!layout || !('totalSupplySlot' in layout) || layout.totalSupplySlot !== undefined)) {
      const adapter = source;
      void (async () => {
        const at = await client.getBlockNumber({ cacheTime: 0 });
        // MiniMe clones expose their parent even when their parent is the zero address.
        if (!layout) await client.readContract({ address: adapter, abi: coverageAbi, functionName: 'parentToken', blockNumber: at });
        const [code] = await Promise.all([client.getCode({ address: layout?.asset ?? adapter, blockNumber: at }),
          client.readContract({ address: adapter, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at })]);
        if (active && code && code !== '0x' && keccak256(code) !== mainnetWETH9CodeHash) setCompleteSource(adapter);
      })().catch(() => {});
    }
    return () => { active = false; };
  }, [assetMode, client, layout, source]);
  const allowPrivateComplete = assetMode === 'erc20' ? allowComplete : !!source && source === completeSource;
  const [review, setReview] = useState<Review>();
  const dispute = review?.ballot.dispute;
  const [created, setCreated] = useState<Address>();
  async function prepare(data: FormData) {
    setReview(undefined); setCreated(undefined);
    if (assetMode === 'erc20' && !erc20Adapter) throw Error('Find or deploy the ERC-20 adapter before reviewing the democracy.');
    const { instance, mode, model } = readSpawnPolicy(data, addresses);
    const launch: Launch = { approval: readTrust(data, 'approval'), veto: readTrust(data, 'veto'), policy: readPolicy(data),
      token: address(weightSource ?? '', 'voting weight source'), instance, title: field(data, 'title'), description: field(data, 'description'), cid: field(data, 'cid') };
    const at = await client.getBlockNumber({ cacheTime: 0 });
    const ballot = await readFactory(client, instance.proposalFactory, at);
    const { packed } = ballot;
    if ((mode === 'enrolled' && (!packed?.enrolled || packed.verifier !== zeroAddress)) ||
        (mode === 'complete' && packed?.enrolled !== false)) {
      throw Error('The configured factory does not match the selected electorate. Choose another ballot processing option.');
    }
    if (packed && packed.source !== launch.token && !(packed.enrolled && packed.source === zeroAddress)) {
      throw Error(`The tally factory covers voting source ${packed.source}. Choose a factory for the selected asset.`);
    }
    if (model) {
      const selectedDispute = mode === 'optimistic' ? parseDisputePolicy(data) : undefined;
      const isPrivate = mode === 'private';
      const privatePolicy = isPrivate && privateAdmissionImageId ? { batchImageId: privateBatchImageId, admissionImageId: privateAdmissionImageId, coordinator: address(field(data, 'keyCoordinator'), 'coordinator') } : undefined;
      if (isPrivate && (!privatePolicy || !addresses.TallyVerifier || !privateTallyImageId)) throw Error('Configure the private verifier and its programs in the network manifest.');
      const enrolled = mode === 'receipt' || (isPrivate && field(data, 'privateElectorate') === 'enrolled') || (mode === 'optimistic' && field(data, 'optimisticElectorate') === 'enrolled');
      if (!enrolled && !(isPrivate ? allowPrivateComplete : allowComplete) && !(selectedDispute && launch.token.toLowerCase() === addresses.MiniMeToken.toLowerCase())) {
        throw Error('Select a reviewed conserving voting source with snapshot supply.');
      }
      const image = isPrivate ? privateTallyImageId : tallyImageId;
      const hasVerifier = addresses.TallyVerifier && image;
      if (enrolled && !hasVerifier) throw Error('The deployment manifest has no enrolled tally verifier or program.');
      const settings = { source: launch.token, enrolled, verifier: hasVerifier ? addresses.TallyVerifier! : zeroAddress, imageId: hasVerifier ? image : zeroHash, privatePolicy };
      if (ballot.base !== model || !ballot.controller || !sameSettings(packed, settings) || !sameDispute(ballot.dispute, selectedDispute)) {
        throw Error('The prepared factory no longer matches the reviewed implementation and tally settings.');
      }
    }
    await checkClaimWindow(client, launch.token, ballot, launch.policy.tabulationDelay, at);
    const trustReads = [...new Set([launch.approval.source, launch.veto.source])].filter(src => src !== zeroAddress).flatMap(src => [
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedTo', args: [account ?? zeroAddress], blockNumber: at }),
      client.readContract({ address: src, abi: delegation, functionName: 'delegatedToAt', args: [account ?? zeroAddress, at], blockNumber: at })
    ]);
    const [controllers] = await Promise.all([readControllers(client, launch, at), ...trustReads,
      client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'balanceOfAt', args: [account ?? zeroAddress, at], blockNumber: at }),
      (launch.policy.quorum !== 2 || packed?.enrolled === false) && client.readContract({ address: launch.token, abi: tokenAbi, functionName: 'totalSupplyAt', args: [at], blockNumber: at }),
      launch.policy.stake !== '0' && client.readContract({ address: launch.instance.bondAsset === zeroAddress ? launch.token : launch.instance.bondAsset, abi: tokenAbi, functionName: 'allowance', args: [account ?? zeroAddress, democracy.address], blockNumber: at })
    ]);
    setReview({ ...launch, controllers, ballot });
  }
  async function submit(r: Review) {
    const manifest = await publishOrImport(storage, { version: 1, kind: 'democracy', title: r.title, description: r.description, chainId,
      context: { parent: democracy.address, parentTopic: topic.id, token: r.token, approval: r.approval, veto: r.veto, policy: r.policy, ...r.instance } }, r.cid);
    const at = await client.getBlockNumber({ cacheTime: 0 });
    const [ballot, controllers] = await Promise.all([
      readFactory(client, r.ballot.address, at, r.ballot), readControllers(client, r, at)
    ]);
    await checkClaimWindow(client, r.token, ballot, r.policy.tabulationDelay, at);
    for (const [source, controller] of r.controllers) {
      if (controllers.get(source) !== controller) throw Error('Delegation control changed. Review the updated launch before submitting.');
    }
    const p = r.policy;
    const args = [
      democracy.address, topic.id, r.token, r.approval, r.veto, BigInt(p.stake), p.quorum,
      [BigInt(p.startDelay), BigInt(p.votingDelay), BigInt(p.tabulationDelay)], manifest.digest, r.instance
    ];
    const receipt = await transact({ address: addresses.DemocracyFactory, abi: factory, functionName: 'spawnWithPolicy', args });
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
        <SpawnPolicyFields separateBond={separateBond} setSeparateBond={setSeparateBond} tallyFactory={addresses.PackedProposalFactory} enrolledFactory={addresses.EnrolledProposalFactory} source={source} allowComplete={allowComplete} allowPrivateComplete={allowPrivateComplete} />
        <PeriodFields topic={topic} nativeETH={nativeETH} proofWeight={assetMode === 'erc20' || !!layout} separateBond={separateBond} /><button type="submit">Review sub-democracy</button>
      </fieldset>
    </form>
    {review && <div className="review"><h3>Launch review</h3>
      {dispute && <p><strong>An incorrect tally can authorize execution if nobody challenges it.</strong> Arrange independent
        monitoring for both approval and veto. Check that observers can fund each challenge and that a proof or recount
        can finish within the response window.</p>}
      <dl>
      <dt>Voting asset</dt><dd>{nativeETH && 'Native ETH · '}{review.token}</dd><dt>Approval</dt><dd>{relationship(review.approval, review.controllers)}</dd><dt>Veto</dt><dd>{relationship(review.veto, review.controllers)}</dd>
      {layout && <><dt>Underlying ERC-20</dt><dd>{layout.asset}</dd></>}
      {layout && 'verifier' in layout && <><dt>ERC-20 view verifier</dt><dd>{layout.verifier}</dd><dt>ERC-20 view program</dt><dd>{layout.imageId}</dd></>}
      {review.ballot.packed?.privatePolicy && <><dt>Ballot privacy</dt><dd>Encrypted commands</dd><dt>Key coordinator</dt><dd>{review.ballot.packed.privatePolicy.coordinator}</dd>
        <dt>Admission program</dt><dd>{review.ballot.packed.privatePolicy.admissionImageId}</dd>
        {review.ballot.packed.privatePolicy.batchImageId && <><dt>Batch program</dt><dd>{review.ballot.packed.privatePolicy.batchImageId}</dd></>}</>}
      <dt>Stake</dt><dd>{review.policy.stake} base units{review.instance.bondAsset !== zeroAddress && ` of ${review.instance.bondAsset}`}</dd>
      <dt>Proposal factory</dt><dd>{review.ballot.address}</dd>
      <dt>Proposal implementation</dt><dd>{review.ballot.base}</dd>
      <dt>Factory controller</dt><dd>{review.ballot.controller ?? 'Controller unavailable.'}</dd>
      {review.ballot.packed ? <><dt>Electorate</dt><dd>{review.ballot.packed.enrolled ? 'Enrolled holders' : 'All token holders at the closing block'}</dd>
        {review.ballot.packed.verifier !== zeroAddress ? <><dt>Tally verifier</dt><dd>{review.ballot.packed.verifier}</dd><dt>Tally program</dt><dd>{review.ballot.packed.imageId}</dd></> :
          <><dt>Tally method</dt><dd>On-chain recount</dd></>}</> : <><dt>Tally method</dt><dd>Individual claims</dd></>}
      {dispute && <><dt>Dispute collateral</dt><dd>{dispute.collateral === zeroAddress ? 'Native currency' : dispute.collateral}</dd>
        <dt>Assertion / challenge bonds (base units)</dt><dd>{String(dispute.assertionBond)} / {String(dispute.challengeBond)}</dd>
        <dt>Challenge / response windows (blocks)</dt><dd>{String(dispute.reviewBlocks)} / {String(dispute.responseBlocks)}</dd>
        <dt>Dispute treasury</dt><dd>{dispute.treasury}</dd></>}
    </dl><WalletPrompt /><button type="button" disabled={task.busy || !account} onClick={() => void task.run(() => submit(review))}>Create sub-democracy</button></div>}
    {task.notice}{created && <a href={'#/democracy/' + created}>Open sub-democracy</a>}
  </section>;
}
