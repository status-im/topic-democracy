import { useEffect, useState } from 'react';
import { BaseError, concatHex, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeFunctionData, encodePacked, keccak256, parseEventLogs, sha256, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { encodeManifest, digestForCid, MAX_PARAMETER_CHOICES } from '../../storage/manifest.ts';
import { parseParameterSignature } from '../../storage/parameterSignature.ts';
import type { Manifest } from '../../storage/manifest.ts';
import { useGovernance } from '../governance.tsx';
import { address, explain, field, hex, MetadataFields, PeriodFields, publishOrImport, readPolicy, uint, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';
import { governance, tokenAbi } from './contracts.ts';
import { simulateAction } from './actionSimulation.ts';
import { supportsParameterProposals } from './parameterFactory.ts';
import { parameterValues } from './parameterValues.ts';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow } from './proofSnapshot.ts';

type Review = { manifest: Manifest & { action: NonNullable<Manifest['action']> }; cid: string; topicManifest?: Manifest; topicCid: string;
  bond: Address; guarded: boolean; start?: bigint; needsAllowance: boolean; allowance: bigint; account?: Address };

async function readBond(client: PublicClient, democracy: Address, blockNumber?: bigint) {
  const contract = { abi: governance, address: democracy, blockNumber };
  try {
    return { bond: await client.readContract({ ...contract, functionName: 'bondAsset' }), guarded: true };
  } catch (e) {
    const missing = e instanceof BaseError && e.walk(cause => cause instanceof ContractFunctionZeroDataError
      || cause instanceof ContractFunctionRevertedError && (!cause.raw || cause.raw === '0x'));
    if (!missing) throw e;
    return { bond: await client.readContract({ ...contract, functionName: 'token' }), guarded: false };
  }
}

export function ProposalForm({ democracy, topic }: TopicProps) {
  const { account, addresses, client, chainId, currentBlockHash, storage, topics, transact } = useGovernance();
  const { token: votingToken } = useVotingToken(democracy.address);
  const nativeETH = !!votingToken && votingToken.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  const erc20Layout = useERC20Weight(votingToken);
  const [review, setReview] = useState<Review>();
  const [parameterFactory, setParameterFactory] = useState<Address | 'unavailable'>();
  const supportsParameters = parameterFactory === topic.proposalFactory;
  const [parameterAttempt, retryParameters] = useState(0);
  useEffect(() => {
    let active = true;
    setParameterFactory(undefined);
    setReview(current => current?.manifest.action.values ? undefined : current);
    void supportsParameterProposals(client, democracy.address, topic)
      .then(supported => { if (active && supported) setParameterFactory(topic.proposalFactory); },
        () => { if (active) setParameterFactory('unavailable'); });
    return () => { active = false; };
  }, [client, democracy.address, topic.id, topic.proposalFactory, parameterAttempt]);
  const [bondConfig, setBondConfig] = useState<Awaited<ReturnType<typeof readBond>>>();
  useEffect(() => { setBondConfig(undefined); }, [client, democracy.address]);
  useEffect(() => {
    let active = true;
    void readBond(client, democracy.address).then(result => { if (active) setBondConfig(result); }, () => {});
    return () => { active = false; };
  }, [client, democracy.address, currentBlockHash]);
  const [mode, setMode] = useState('topic');
  const [created, setCreated] = useState<Address>();
  const task = useAction();
  const children = topics.filter(t => t.democracy.toLowerCase() === democracy.address.toLowerCase());
  async function checkedStart(start?: bigint) {
    const earliest = await client.getBlockNumber({ cacheTime: 0 }) + topic.startDelay + 1n;
    if (start !== undefined && start < earliest) throw Error('Choose a later voting start block.');
    return start ?? earliest + 3n;
  }
  async function prepare(form: FormData) {
    setReview(undefined); setCreated(undefined);
    let destination = democracy.address;
    let data: Hex;
    let signature: string | undefined;
    let values: Hex[] | undefined;
    let topicManifest: Manifest | undefined;
    const topicCid = field(form, 'topicCid');
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    if (mode === 'parameter') {
      destination = address(field(form, 'destination'), 'destination');
      ({ signature, selector: data } = parseParameterSignature(field(form, 'signature')));
      values = parameterValues(field(form, 'values'));
    } else if (mode === 'advanced') {
      destination = address(field(form, 'destination'), 'destination');
      data = hex(field(form, 'calldata'), 'calldata');
    } else if (mode === 'bond') {
      data = encodeFunctionData({ abi: governance, functionName: 'setBondAsset', args: [address(field(form, 'bondAsset') || zeroAddress, 'bond asset', true)] });
    } else if (mode === 'allowance') {
      data = encodeFunctionData({ abi: governance, functionName: 'changeTopicAllowance', args: [
        hex(field(form, 'targetTopic'), 'topic', 32), [address(field(form, 'destination'), 'permission destination', true)],
        [hex(field(form, 'selector'), 'selector', 4)], [field(form, 'allowed') === 'true']
      ] });
    } else {
      const label = field(form, 'topicTitle');
      const parent = hex(field(form, 'parent'), 'parent topic', 32);
      const id = keccak256(encodePacked(['bytes32','string'], [parent, label]));
      const policy = readPolicy(form);
      const proposalFactory = address(field(form, 'proposalFactory') || topic.proposalFactory, 'proposal factory');
      const source = await client.readContract({ address: democracy.address, abi: governance, functionName: 'token', blockNumber });
      await checkClaimWindow(client, source, proposalFactory, policy.tabulationDelay, blockNumber);
      const dests: Address[] = [], sigs: Hex[] = [];
      if (field(form, 'destination') || field(form, 'selector')) {
        dests.push(address(field(form, 'destination'), 'permission destination', true));
        sigs.push(hex(field(form, 'selector'), 'selector', 4));
      }
      topicManifest = { version: 1, kind: 'topic', chainId, title: label, description: field(form, 'topicDescription'),
        context: { democracy: democracy.address, topic: id, parent, proposalFactory, policy, destinations: dests, selectors: sigs } };
      const digest = topicCid ? digestForCid(topicCid) : sha256(encodeManifest(topicManifest));
      data = encodeFunctionData({ abi: governance, functionName: 'addTopicWithManifest', args: [
        id, proposalFactory, parent, BigInt(policy.stake), policy.quorum,
        [BigInt(policy.startDelay), BigInt(policy.votingDelay), BigInt(policy.tabulationDelay)], dests, sigs, digest
      ] });
    }
    const [allowed, { bond, guarded }] = await Promise.all([
      client.readContract({ abi: governance, address: democracy.address, functionName: 'isTopicAllowed', args: [topic.id, destination, data], blockNumber }),
      readBond(client, democracy.address, blockNumber)
    ]);
    if (!allowed) throw Error('This topic does not have permission to call that destination and selector.');
    const simulate = (calldata: Hex) => simulateAction(client, { democracy: democracy.address, destination, data: calldata, bond, blockNumber });
    if (values) {
      const code = await client.getCode({ address: destination, blockNumber });
      if (!code || code === '0x') throw Error('The parameter destination must be a deployed contract.');
      await Promise.all(values.map(async (value, i) => {
        try { await simulate(concatHex([data, value])); }
        catch (error) { throw Error(`Simulation failed for choice ${i + 1}. ${explain(error)}`); }
      }));
    } else await simulate(data);
    const allowance = topic.stake && account ? await client.readContract({ abi: tokenAbi, address: bond, functionName: 'allowance', args: [account, democracy.address], blockNumber }) : 0n;
    const fixedStart = field(form, 'start');
    const start = fixedStart ? uint(fixedStart, 'voting start', 1n) : undefined;
    if (start !== undefined) await checkedStart(start);
    setReview({ manifest: { version: 1, kind: 'proposal', chainId, title: field(form, 'title'), description: field(form, 'description'),
      context: { democracy: democracy.address }, action: { topic: topic.id, destination, data, values, signature } },
      cid: field(form, 'cid'), topicManifest, topicCid, bond, guarded, start, needsAllowance: allowance < topic.stake, allowance, account });
  }
  async function approveStake(r: Review) {
    if (!account || r.account !== account) throw Error('Review again with the connected wallet.');
    const desired = r.allowance > 0n ? 0n : topic.stake;
    if ((await readBond(client, democracy.address)).bond !== r.bond) throw Error('The proposal bond asset changed. Review the proposal again.');
    await transact({ address: r.bond, abi: tokenAbi, functionName: 'approve', args: [democracy.address, desired], optionalApprovalReturn: true });
    const allowance = await client.readContract({ address: r.bond, abi: tokenAbi, functionName: 'allowance', args: [account, democracy.address] });
    if (allowance !== desired) throw Error('The bond token did not set the requested allowance. Review the proposal again.');
    setReview({ ...r, allowance, needsAllowance: allowance < topic.stake });
    return desired ? 'Stake allowance confirmed.' : 'Previous allowance cleared.';
  }
  async function submit(r: Review) {
    if (r.topicManifest) await publishOrImport(storage, r.topicManifest, r.topicCid);
    const ref = await publishOrImport(storage, r.manifest, r.cid);
    const start = await checkedStart(r.start);
    const call = { address: democracy.address, abi: governance, blockTag: 'pending' as const };
    const { topic: topicId, destination, data, values } = r.manifest.action;
    const args = [topicId, destination, data, start, ref.digest];
    const request = values
      ? { functionName: 'newParameterProposal', args: [topicId, destination, data, values, start, ref.digest, r.bond] }
      : r.guarded && topic.stake > 0n
        ? { functionName: 'newProposalWithBond', args: [...args, r.bond] }
        : { functionName: 'newProposalWithManifest', args };
    const receipt = await transact({ ...call, ...request });
    const event = parseEventLogs({ abi: governance, logs: receipt.logs, eventName: 'ProposalCreated' }).find(e => e.address.toLowerCase() === democracy.address.toLowerCase());
    setCreated(event?.args.approval); setReview(undefined);
    return 'Proposal created.';
  }
  const unavailable = mode === 'parameter' && !supportsParameters;
  const action = unavailable ? undefined : review?.manifest.action;
  return <section className="action-panel">
    <form onChange={() => { setReview(undefined); setCreated(undefined); }} onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset disabled={task.busy}>
        <MetadataFields noun="Proposal" />
        <label>Action<select aria-label="Action" value={mode} onChange={e => setMode(e.target.value)}>
          <option value="topic">Add topic</option><option value="allowance" disabled={!children.some(t => t.id !== zeroHash)}>Change topic permission</option>
          {bondConfig?.guarded && <option value="bond">Change proposal bond asset</option>}
          {(supportsParameters || mode === 'parameter') && <option value="parameter" disabled={!supportsParameters}>Choose a parameter</option>}
          <option value="advanced">Advanced calldata</option>
        </select></label>
        {parameterFactory === 'unavailable' ? <p role="status">Could not check whether this topic supports parameter proposals.{' '}
          <button type="button" onClick={() => retryParameters(n => n + 1)}>Retry parameter lookup</button>
        </p> : unavailable && <p role="status">Parameter proposals are unavailable with the current topic factory.</p>}
        {mode === 'topic' && <>
          <label>New topic name<input name="topicTitle" required maxLength={160} /></label>
          <label>Topic description<textarea name="topicDescription" rows={2} /></label>
          <label>Parent topic<select name="parent" defaultValue={topic.id}>{children.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
          <PeriodFields topic={topic} nativeETH={nativeETH} proofWeight={!!erc20Layout} separateBond={!!bondConfig && bondConfig.bond !== votingToken} />
          <details><summary>Initial permission and pinned topic manifest</summary><PermissionFields />
            <label>Proposal factory address<input name="proposalFactory" defaultValue={topic.proposalFactory} required spellCheck={false} /></label>
            <label>Pinned topic CID<input name="topicCid" spellCheck={false} /></label>
          </details>
        </>}
        {mode === 'bond' && <label>New ERC-20 proposal bond address<input name="bondAsset" spellCheck={false} placeholder="Leave empty to use the voting asset" /></label>}
        {mode === 'allowance' && <>
          <label>Target topic<select name="targetTopic" required>{children.filter(t => t.id !== zeroHash).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
          <PermissionFields required /><label>Permission<select aria-label="Permission" name="allowed"><option value="true">Allow</option><option value="false">Revoke</option></select></label>
        </>}
        {(mode === 'advanced' || mode === 'parameter') && <label>Destination contract<input name="destination" required spellCheck={false} /></label>}
        {mode === 'advanced' && <label>Calldata<textarea name="calldata" required placeholder="0x…" spellCheck={false} /></label>}
        {mode === 'parameter' && <>
          <label>Function signature claim<input name="signature" required placeholder="setLimit(uint256)" spellCheck={false} aria-describedby="parameter-abi-warning" /></label>
          <p id="parameter-abi-warning"><strong>Verify the target ABI.</strong> Even a successful simulation can call another function or ignore the value. Check the function and argument type against the deployed contract’s source.</p>
          <label>Allowed values<textarea name="values" required rows={4} maxLength={1024} spellCheck={false} aria-describedby="value-format" /></label>
          <small id="value-format">Use one static argument such as uint256, address, bool or bytes32. Enter 2 to {MAX_PARAMETER_CHOICES} distinct ABI words, one per line. Use decimal integers, addresses or 32-byte hex values.</small>
          <p>Vote on the parent proposal and approve any number of values. Among values that pass the topic quorum, the highest approval weight wins. A tie for first place, no passing value, parent rejection or a veto prevents execution.</p>
        </>}
        <label>Voting start block (optional)<input name="start" placeholder="Schedule automatically" inputMode="numeric" /></label>
        <button type="submit" disabled={unavailable}>Review proposal</button>
      </fieldset>
    </form>
    {review && action && <div className="review"><h3>Proposal review</h3>
      <dl><dt>Destination</dt><dd>{action.destination}</dd><dt>Function selector</dt><dd>{action.data.slice(0, 10)}</dd>
        {action.signature && <><dt>Signature claim</dt><dd>{action.signature}</dd></>}
        <dt>Permission</dt><dd>Allowed by {topic.title}</dd><dt>Action simulation</dt><dd>Successful from the democracy address</dd>
        <dt>Stake</dt><dd>{String(topic.stake)} base units of {review.bond}</dd><dt>Voting starts</dt><dd>{review.start?.toString() ?? `Current block + ${topic.startDelay + 4n} at submission`}</dd></dl>
      {action.values ? <><h4>Exact calldata per choice</h4><ol>{action.values.map(value =>
        <li key={value}><code>{concatHex([action.data, value])}</code></li>)}</ol></> :
        <details><summary>Exact calldata</summary><code>{action.data}</code></details>}
      <WalletPrompt />{account && account !== review.account && <p>Review again with the connected account.</p>}
      {review.needsAllowance ? <button type="button" disabled={task.busy || !account || account !== review.account} onClick={() => void task.run(() => approveStake(review))}>{review.allowance ? 'Clear previous stake allowance' : 'Approve stake allowance'}</button> :
        <button type="button" disabled={task.busy || !account || account !== review.account} onClick={() => void task.run(() => submit(review))}>Submit proposal</button>}
    </div>}
    {task.notice}{created && <a href={'#/democracy/' + democracy.address + '/proposal/' + created}>Open proposal</a>}
  </section>;
}

function PermissionFields({ required = false }: { required?: boolean }) {
  return <><label>Permission destination<input name="destination" required={required} spellCheck={false} /></label>
    <label>Allowed function selector<input name="selector" required={required} spellCheck={false} placeholder="0x12345678" /></label>
    <small>The zero address applies to all destinations. A zero selector allows every function.</small></>;
}
