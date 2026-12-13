import { useEffect, useRef, useState } from 'react';
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeFunctionData, encodePacked, keccak256, parseEventLogs, sha256, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { encodeManifest, digestForCid } from '../../storage/manifest.ts';
import type { Manifest } from '../../storage/manifest.ts';
import { missingSelector } from '../../utils/legacyTrack.ts';
import { useGovernance } from '../governance.tsx';
import { sameAccounts } from '../model.ts';
import { address, field, hex, MetadataFields, PeriodFields, publishOrImport, readPolicy, uint, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';
import { governance, tokenAbi } from './contracts.ts';
import { simulateAction } from './actionSimulation.ts';
import { useERC20Weight } from './useERC20Weight.ts';
import { checkClaimWindow, checkVotingSupply, exceptionTopics, requiresSupply, reviewExceptions, topicsCurrent, unchangedPolicy } from './proofSnapshot.ts';
import { readFactory } from './spawnFactory.ts';
import { decodeExceptions, ExceptionField, ExceptionList, ProposedExceptions, readQuorumExceptions } from './QuorumExceptions.tsx';

type Review = { manifest: Manifest; cid: string; topicManifest?: Manifest; topicCid: string; bond: Address; guarded: boolean;
  destination: Address; data: Hex; start?: bigint; needsAllowance: boolean; allowance: bigint; account?: Address;
  currentExceptions?: readonly Address[] } & Awaited<ReturnType<typeof reviewExceptions>>;

const changedExceptions = 'The current quorum exceptions changed. Review the proposal again before submitting.';
const changedPolicy = 'The topics, voting source or factory settings changed. Review the proposal again before submitting.';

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
  const { account, addresses, client, chainId, currentBlock, currentBlockHash, storage, topics, transact } = useGovernance();
  const { token: votingToken } = useVotingToken(democracy.address);
  const nativeETH = !!votingToken && votingToken.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  const erc20Layout = useERC20Weight(votingToken);
  const [bondConfig, setBondConfig] = useState<Awaited<ReturnType<typeof readBond>>>();
  useEffect(() => { setBondConfig(undefined); }, [client, democracy.address]);
  useEffect(() => {
    let active = true;
    void readBond(client, democracy.address).then(result => { if (active) setBondConfig(result); }, () => {});
    return () => { active = false; };
  }, [client, democracy.address, currentBlockHash]);
  const [mode, setMode] = useState('topic');
  const [review, setReview] = useState<Review>();
  const [created, setCreated] = useState<Address>();
  const task = useAction();
  const children = topics.filter(t => t.democracy.toLowerCase() === democracy.address.toLowerCase());
  const current = democracy.quorumExceptions ?? [];
  const settings = exceptionTopics(children);
  const latestSettings = useRef(settings);
  useEffect(() => { latestSettings.current = settings; }, [settings]);
  const stale = review?.currentExceptions && !sameAccounts(review.currentExceptions, current) ? changedExceptions
    : review?.policy && (review.policy.topics !== settings || votingToken && review.policy.source !== votingToken) ? changedPolicy : undefined;
  async function checkExceptions(expected: readonly Address[], blockNumber?: bigint, allowLegacy = false) {
    const live = await client.readContract({ address: democracy.address, abi: governance, functionName: 'quorumExceptions', blockNumber })
      .catch(error => {
        if (allowLegacy && missingSelector(error)) return undefined;
        throw error;
      });
    if (live === undefined) return;
    if (!sameAccounts(expected, live)) {
      setReview(undefined);
      throw Error(changedExceptions);
    }
    return expected;
  }
  async function recheck(r: Review) {
    if (!r.currentExceptions) return;
    const at = await client.getBlockNumber({ cacheTime: 0 });
    await checkExceptions(r.currentExceptions, at);
    if (r.policy && (!await topicsCurrent(client, democracy.address, children, currentBlock, at)
      || !await unchangedPolicy(client, democracy.address, r.policy, at) || r.policy.topics !== latestSettings.current)) {
      setReview(undefined);
      throw Error(changedPolicy);
    }
  }
  async function checkedStart(start?: bigint) {
    const earliest = await client.getBlockNumber({ cacheTime: 0 }) + topic.startDelay + 1n;
    if (start !== undefined && start < earliest) throw Error('Choose a later voting start block.');
    return start ?? earliest + 3n;
  }
  async function prepare(form: FormData) {
    setReview(undefined); setCreated(undefined);
    let destination = democracy.address;
    let data: Hex;
    let topicManifest: Manifest | undefined;
    const topicCid = field(form, 'topicCid');
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    if (mode === 'advanced') {
      destination = address(field(form, 'destination'), 'destination');
      data = hex(field(form, 'calldata'), 'calldata');
    } else if (mode === 'exceptions') {
      data = encodeFunctionData({ abi: governance, functionName: 'setQuorumExceptions', args: [readQuorumExceptions(form)] });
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
      const ballot = current.length ? await readFactory(client, proposalFactory, blockNumber) : undefined;
      if (ballot && requiresSupply(policy.quorum, ballot.packed?.enrolled)) await checkVotingSupply(client, source, current, blockNumber);
      await checkClaimWindow(client, source, ballot ?? proposalFactory, policy.tabulationDelay, blockNumber, current.length);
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
    await simulateAction(client, { democracy: democracy.address, destination, data, bond, blockNumber });
    const accounts = decodeExceptions(democracy.address, destination, data);
    const currentExceptions = accounts || topicManifest
      ? await checkExceptions(current, blockNumber, !!topicManifest && democracy.quorumExceptions === undefined) : undefined;
    if (accounts?.length && !await topicsCurrent(client, democracy.address, children, currentBlock, blockNumber)) {
      throw Error(changedPolicy);
    }
    const checks = accounts ? await reviewExceptions(client, democracy.address, children, accounts, blockNumber) : { warnings: [] };
    const allowance = topic.stake && account ? await client.readContract({ abi: tokenAbi, address: bond, functionName: 'allowance', args: [account, democracy.address], blockNumber }) : 0n;
    const fixedStart = field(form, 'start');
    const start = fixedStart ? uint(fixedStart, 'voting start', 1n) : undefined;
    if (start !== undefined) await checkedStart(start);
    setReview({ manifest: { version: 1, kind: 'proposal', chainId, title: field(form, 'title'), description: field(form, 'description'),
      context: { democracy: democracy.address }, action: { topic: topic.id, destination, data } },
      cid: field(form, 'cid'), topicManifest, topicCid, bond, guarded, destination, data, start, needsAllowance: allowance < topic.stake, allowance, account,
      currentExceptions, ...checks });
  }
  async function approveStake(r: Review) {
    if (!account || r.account !== account) throw Error('Review again with the connected wallet.');
    await recheck(r);
    const desired = r.allowance > 0n ? 0n : topic.stake;
    if ((await readBond(client, democracy.address)).bond !== r.bond) throw Error('The proposal bond asset changed. Review the proposal again.');
    await transact({ address: r.bond, abi: tokenAbi, functionName: 'approve', args: [democracy.address, desired], optionalApprovalReturn: true });
    const allowance = await client.readContract({ address: r.bond, abi: tokenAbi, functionName: 'allowance', args: [account, democracy.address] });
    if (allowance !== desired) throw Error('The bond token did not set the requested allowance. Review the proposal again.');
    setReview({ ...r, allowance, needsAllowance: allowance < topic.stake });
    return desired ? 'Stake allowance confirmed.' : 'Previous allowance cleared.';
  }
  async function submit(r: Review) {
    await recheck(r);
    if (r.topicManifest) await publishOrImport(storage, r.topicManifest, r.topicCid);
    const ref = await publishOrImport(storage, r.manifest, r.cid);
    const start = await checkedStart(r.start);
    // Publishing the manifest can span the execution of another replacement.
    await recheck(r);
    const call = { address: democracy.address, abi: governance, blockTag: 'pending' as const };
    const args = [topic.id, r.destination, r.data, start, ref.digest] as const;
    const receipt = r.guarded && topic.stake > 0n
      ? await transact({ ...call, functionName: 'newProposalWithBond', args: [...args, r.bond] })
      : await transact({ ...call, functionName: 'newProposalWithManifest', args });
    const event = parseEventLogs({ abi: governance, logs: receipt.logs, eventName: 'ProposalCreated' }).find(e => e.address.toLowerCase() === democracy.address.toLowerCase());
    setCreated(event?.args.approval); setReview(undefined);
    return 'Proposal created.';
  }
  return <section className="action-panel">
    <form onChange={() => { setReview(undefined); setCreated(undefined); }} onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset disabled={task.busy}>
        <MetadataFields noun="Proposal" />
        <label>Action<select aria-label="Action" value={mode} onChange={e => setMode(e.target.value)}>
          <option value="topic">Add topic</option><option value="allowance" disabled={!children.some(t => t.id !== zeroHash)}>Change topic permission</option>
          <option value="exceptions">Change quorum exceptions</option>
          {bondConfig?.guarded && <option value="bond">Change proposal bond asset</option>}<option value="advanced">Advanced calldata</option>
        </select></label>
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
        {mode === 'exceptions' && <ExceptionField current={current} />}
        {mode === 'bond' && <label>New ERC-20 proposal bond address<input name="bondAsset" spellCheck={false} placeholder="Leave empty to use the voting asset" /></label>}
        {mode === 'allowance' && <>
          <label>Target topic<select name="targetTopic" required>{children.filter(t => t.id !== zeroHash).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
          <PermissionFields required /><label>Permission<select aria-label="Permission" name="allowed"><option value="true">Allow</option><option value="false">Revoke</option></select></label>
        </>}
        {mode === 'advanced' && <><label>Destination contract<input name="destination" required spellCheck={false} /></label>
          <label>Calldata<textarea name="calldata" required placeholder="0x…" spellCheck={false} /></label></>}
        <label>Voting start block (optional)<input name="start" placeholder="Schedule automatically" inputMode="numeric" /></label>
        <button type="submit">Review proposal</button>
      </fieldset>
    </form>
    {stale ? <p role="alert">{stale}</p> : review && <div className="review"><h3>Proposal review</h3>
      {review.warnings.length > 0 && <div role="alert">
        <p>These topics may run out of time to post an optimistic tally after proving the excluded balances. Future proposals can still use a proof or recount.</p>
        <ul>{review.warnings.map(({ id, title, delay, required }) => <li key={id}>
          <a href={'#/democracy/' + democracy.address + '/topic/' + id}>{title}</a> needs at least {String(required)} blocks and allows {String(delay)}.
        </li>)}</ul>
      </div>}
      <dl><dt>Destination</dt><dd>{review.destination}</dd><dt>Function selector</dt><dd>{review.data.length >= 10 ? review.data.slice(0, 10) : 'No selector'}</dd>
        {review.currentExceptions && <ExceptionList label="Current quorum exceptions" accounts={review.currentExceptions} />}
        <ProposedExceptions democracy={democracy.address} destination={review.destination} data={review.data} />
        <dt>Permission</dt><dd>Allowed by {topic.title}</dd><dt>Action simulation</dt><dd>Successful from the democracy address</dd>
        <dt>Stake</dt><dd>{String(topic.stake)} base units of {review.bond}</dd><dt>Voting starts</dt><dd>{review.start?.toString() ?? `Current block + ${topic.startDelay + 4n} at submission`}</dd></dl>
      <details><summary>Exact calldata</summary><code>{review.data}</code></details>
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
