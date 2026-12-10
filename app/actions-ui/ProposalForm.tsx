import { useState } from 'react';
import { encodeFunctionData, encodePacked, keccak256, parseEventLogs, sha256, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { encodeManifest, digestForCid } from '../../storage/manifest.ts';
import type { Manifest } from '../../storage/manifest.ts';
import { useGovernance } from '../governance.tsx';
import { address, field, hex, MetadataFields, PeriodFields, publishOrImport, readPolicy, uint, useAction, useVotingToken, WalletPrompt } from './common.tsx';
import type { TopicProps } from './common.tsx';
import { governance, tokenAbi } from './contracts.ts';

type Review = { manifest: Manifest; cid: string; topicManifest?: Manifest; topicCid: string; token: Address;
  destination: Address; data: Hex; start?: bigint; needsAllowance: boolean; allowance: bigint; account?: Address };

export function ProposalForm({ democracy, topic }: TopicProps) {
  const { account, addresses, client, chainId, storage, topics, transact } = useGovernance();
  const { token: votingToken } = useVotingToken(democracy.address);
  const nativeETH = !!votingToken && votingToken.toLowerCase() === addresses.NativeETHWeight?.toLowerCase();
  const [mode, setMode] = useState('topic');
  const [review, setReview] = useState<Review>();
  const [created, setCreated] = useState<Address>();
  const task = useAction();
  const children = topics.filter(t => t.democracy.toLowerCase() === democracy.address.toLowerCase());
  async function prepare(form: FormData) {
    setReview(undefined); setCreated(undefined);
    let destination = democracy.address;
    let data: Hex;
    let topicManifest: Manifest | undefined;
    const topicCid = field(form, 'topicCid');
    if (mode === 'advanced') {
      destination = address(field(form, 'destination'), 'destination');
      data = hex(field(form, 'calldata'), 'calldata');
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
      const dests: Address[] = [], sigs: Hex[] = [];
      if (field(form, 'destination') || field(form, 'selector')) {
        dests.push(address(field(form, 'destination'), 'permission destination', true));
        sigs.push(hex(field(form, 'selector'), 'selector', 4));
      }
      topicManifest = { version: 1, kind: 'topic', chainId, title: label, description: field(form, 'topicDescription'),
        context: { democracy: democracy.address, topic: id, parent, proposalFactory: topic.proposalFactory, policy, destinations: dests, selectors: sigs } };
      const digest = topicCid ? digestForCid(topicCid) : sha256(encodeManifest(topicManifest));
      data = encodeFunctionData({ abi: governance, functionName: 'addTopicWithManifest', args: [
        id, topic.proposalFactory, parent, BigInt(policy.stake), policy.quorum,
        [BigInt(policy.startDelay), BigInt(policy.votingDelay), BigInt(policy.tabulationDelay)], dests, sigs, digest
      ] });
    }
    const [allowed, token] = await Promise.all([
      client.readContract({ abi: governance, address: democracy.address, functionName: 'isTopicAllowed', args: [topic.id, destination, data] }),
      client.readContract({ abi: governance, address: democracy.address, functionName: 'token' })
    ]);
    if (!allowed) throw Error('This topic does not have permission to call that destination and selector.');
    await client.call({ account: democracy.address, to: destination, data });
    const allowance = topic.stake && account ? await client.readContract({ abi: tokenAbi, address: token, functionName: 'allowance', args: [account, democracy.address] }) : 0n;
    const fixedStart = field(form, 'start');
    const start = fixedStart ? uint(fixedStart, 'voting start', 1n) : undefined;
    if (start !== undefined && start < await client.getBlockNumber() + topic.startDelay + 1n) throw Error('Choose a later voting start block.');
    setReview({ manifest: { version: 1, kind: 'proposal', chainId, title: field(form, 'title'), description: field(form, 'description'),
      context: { democracy: democracy.address }, action: { topic: topic.id, destination, data } },
      cid: field(form, 'cid'), topicManifest, topicCid, token, destination, data, start, needsAllowance: allowance < topic.stake, allowance, account });
  }
  async function approveStake(r: Review) {
    if (!account || r.account !== account) throw Error('Review again with the connected wallet.');
    const desired = r.allowance > 0n ? 0n : topic.stake;
    await transact({ address: r.token, abi: tokenAbi, functionName: 'approve', args: [democracy.address, desired] });
    setReview({ ...r, allowance: desired, needsAllowance: desired < topic.stake });
    return desired ? 'Stake allowance confirmed.' : 'Previous allowance cleared.';
  }
  async function submit(r: Review) {
    if (r.topicManifest) await publishOrImport(storage, r.topicManifest, r.topicCid);
    const ref = await publishOrImport(storage, r.manifest, r.cid);
    const start = r.start ?? await client.getBlockNumber({ cacheTime: 0 }) + topic.startDelay + 4n;
    const receipt = await transact({ address: democracy.address, abi: governance, functionName: 'newProposalWithManifest',
      args: [topic.id, r.destination, r.data, start, ref.digest] });
    const event = parseEventLogs({ abi: governance, logs: receipt.logs, eventName: 'ProposalCreated' }).find(e => e.address.toLowerCase() === democracy.address.toLowerCase());
    setCreated(event?.args.approval); setReview(undefined);
    return 'Proposal created.';
  }
  return <section className="action-panel">
    <form onChange={() => { setReview(undefined); setCreated(undefined); }} onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void task.run(() => prepare(data)); }}>
      <fieldset disabled={task.busy}>
        <MetadataFields noun="Proposal" />
        <label>Action<select aria-label="Action" value={mode} onChange={e => setMode(e.target.value)}>
          <option value="topic">Add topic</option><option value="allowance" disabled={!children.some(t => t.id !== zeroHash)}>Change topic permission</option><option value="advanced">Advanced calldata</option>
        </select></label>
        {mode === 'topic' && <>
          <label>New topic name<input name="topicTitle" required maxLength={160} /></label>
          <label>Topic description<textarea name="topicDescription" rows={2} /></label>
          <label>Parent topic<select name="parent" defaultValue={topic.id}>{children.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
          <PeriodFields topic={topic} nativeETH={nativeETH} />
          <details><summary>Initial permission and pinned topic manifest</summary><PermissionFields />
            <label>Pinned topic CID<input name="topicCid" spellCheck={false} /></label>
          </details>
        </>}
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
    {review && <div className="review"><h3>Proposal review</h3>
      <dl><dt>Destination</dt><dd>{review.destination}</dd><dt>Function selector</dt><dd>{review.data.length >= 10 ? review.data.slice(0, 10) : 'No selector'}</dd>
        <dt>Permission</dt><dd>Allowed by {topic.title}</dd><dt>Action simulation</dt><dd>Successful from the democracy address</dd>
        <dt>Stake</dt><dd>{String(topic.stake)} base units of {review.token}</dd><dt>Voting starts</dt><dd>{review.start?.toString() ?? `Current block + ${topic.startDelay + 4n} at submission`}</dd></dl>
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
