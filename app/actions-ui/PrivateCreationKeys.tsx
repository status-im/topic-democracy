import { useEffect, useState, type ReactNode } from 'react';
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodePacked, getAddress, keccak256, parseAbi, zeroHash, type Address, type Hex, type PublicClient } from 'viem';
import { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { address, explain, hex, uint, useAction } from './common.tsx';
import { downloadBallot } from './ballotFiles.ts';
import { privateAbi, readPrivateImage } from './privateInbox.ts';

const baseAbi = parseAbi(['function base() view returns(address)']);
const keysAbi = parseAbi([
  'function keyPairRegistry() view returns(address)',
  'function keyPairScope((address democracy,address proposer,address factory,bytes32 action,uint256 start,uint256 approvalEnd,uint256 vetoEnd,uint256 tabulationDelay,address approveDelegation,address vetoDelegation,uint8 quorum) request) view returns(bytes32)',
  'function provisionKeyPair(bytes32 scope,bytes32 approvalKey,bytes32 vetoKey)',
  'function provisionedKeyPairs(bytes32 scope) view returns(bytes32 approvalKey,bytes32 vetoKey)'
]);
type Policy = { base: Address; registry: Address; coordinator: Address };
type KeyRequest = { format: 'private-proposal-keys'; version: 1; chainId: number; democracy: Address; topic: Hex;
  proposer: Address; destination: Address; calldata: Hex; start: string; scope: Hex };
export type PrivateCreation = { policy: Policy; request: KeyRequest };

export async function privatePolicy(client: PublicClient, factory: Address, blockNumber?: bigint) {
  const height = blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  let base: Address;
  try { base = await client.readContract({ address: factory, abi: baseAbi, blockNumber: height, functionName: 'base' }); }
  catch (e) {
    if (e instanceof BaseError && e.walk(err => err instanceof ContractFunctionZeroDataError ||
        err instanceof ContractFunctionRevertedError && (!err.raw || err.raw === '0x'))) return;
    throw e;
  }
  if (!await readPrivateImage(client, base, height)) return;
  const [registry, coordinator] = await Promise.all([
    client.readContract({ address: base, abi: keysAbi, blockNumber: height, functionName: 'keyPairRegistry' }),
    client.readContract({ address: base, abi: privateAbi, blockNumber: height, functionName: 'coordinator' })
  ]);
  return { base, registry, coordinator };
}

export async function creationKeys(client: PublicClient, chainId: number, topic: TopicItem, policy: Policy,
    proposer: Address, destination: Address, calldata: Hex, start: bigint): Promise<PrivateCreation> {
  const action = keccak256(encodePacked(['bytes32','address','bytes'], [topic.id, destination, calldata]));
  const approvalEnd = start + topic.votingDelay;
  const scope = await client.readContract({ address: policy.registry, abi: keysAbi, functionName: 'keyPairScope', args: [{
    democracy: topic.democracy, proposer, factory: topic.proposalFactory, action, start, approvalEnd,
    vetoEnd: approvalEnd + topic.startDelay, tabulationDelay: topic.tabulationDelay,
    approveDelegation: topic.approveDelegation, vetoDelegation: topic.vetoDelegation, quorum: topic.quorum
  }] });
  return { policy, request: { format: 'private-proposal-keys', version: 1, chainId, democracy: topic.democracy, topic: topic.id,
    proposer, destination, calldata, start: String(start), scope } };
}

export function reservedKeys(client: PublicClient, plan: PrivateCreation) {
  return client.readContract({ address: plan.policy.registry, abi: keysAbi, functionName: 'provisionedKeyPairs', args: [plan.request.scope] });
}

export function PrivateCreationKeys({ plan, topic, children }: { plan: PrivateCreation; topic: TopicItem; children?: (keys: readonly [Hex, Hex]) => ReactNode }) {
  const { account, currentBlock, currentBlockHash, client, transact } = useGovernance();
  const task = useAction();
  const [keys, setKeys] = useState<readonly [Hex, Hex]>(), [failure, setFailure] = useState('');
  const [approval, setApproval] = useState(''), [veto, setVeto] = useState('');
  const { policy, request } = plan;
  useEffect(() => {
    let active = true;
    void reservedKeys(client, plan).then(pair => { if (active) { setKeys(pair); setFailure(''); } },
      e => { if (active) { setKeys(undefined); setFailure(explain(e)); } });
    return () => { active = false; };
  }, [client, plan, currentBlockHash]);
  const ready = keys && keys[0] !== zeroHash && keys[1] !== zeroHash;
  const expired = currentBlock + topic.startDelay + 1n > BigInt(request.start);
  const canProvision = keys && !ready && !expired && account === policy.coordinator;
  return <section className="review" aria-label="Private track keys"><h3>Private track keys</h3>
    <p>Approval and veto each use a different X25519 public key. The coordinator reserves both keys for this proposal before the proposer creates it.</p>
    <dl><dt>Coordinator</dt><dd>{policy.coordinator}</dd><dt>Proposer</dt><dd>{request.proposer}</dd>
      <dt>Voting start block</dt><dd>{request.start}</dd><dt>Key request</dt><dd>{request.scope}</dd></dl>
    <button type="button" onClick={() => downloadBallot('private-proposal-keys.json', request)}>Export public key request</button>
    {failure && <p role="alert">{failure}</p>}
    {ready && <dl><dt>Approval public key</dt><dd>{keys[0]}</dd><dt>Veto public key</dt><dd>{keys[1]}</dd></dl>}
    {expired && <p>Choose a later start block and review a new key request.</p>}
    {keys && !ready && !expired && !canProvision && <p>Send the public key request to the coordinator. They can import it on this topic’s New proposal page.</p>}
    {canProvision && <fieldset disabled={task.busy}><legend>Reserve encryption keys</legend>
      <p>Generate two fresh key pairs locally with <code>private-prover keygen NEW_SECRET_FILE</code>. Enter only the public keys printed by the command.</p>
      <label>Approval X25519 public key<input value={approval} onChange={e => setApproval(e.target.value)} spellCheck={false} /></label>
      <label>Veto X25519 public key<input value={veto} onChange={e => setVeto(e.target.value)} spellCheck={false} /></label>
      <button type="button" onClick={() => void task.run(async () => {
        const a = hex(approval.trim(), 'approval public key', 32), v = hex(veto.trim(), 'veto public key', 32);
        if (a === zeroHash || v === zeroHash || a.toLowerCase() === v.toLowerCase()) throw Error('Use two different, nonzero public keys.');
        const current = await privatePolicy(client, topic.proposalFactory);
        if (current?.base !== policy.base || current.registry !== policy.registry) throw Error('The factory changed. Review a new key request.');
        await transact({ address: policy.registry, abi: keysAbi, functionName: 'provisionKeyPair', args: [request.scope, a, v] });
        setKeys(await reservedKeys(client, plan)); return 'Both public keys reserved for this proposal.';
      })}>Reserve track keys</button></fieldset>}
    {task.notice}{ready && !expired && children?.(keys)}
  </section>;
}

export function ImportedKeyRequest({ topic, policy }: { topic: TopicItem; policy: Policy }) {
  const { chainId, client, account } = useGovernance();
  const [imported, setImported] = useState<PrivateCreation>();
  const task = useAction();
  if (account !== policy.coordinator) return null;
  return <details><summary>Provision keys for another proposer</summary>
    <label>Import public key request<input type="file" accept=".json,application/json" onChange={e => {
      const file = e.target.files?.[0]; e.target.value = ''; setImported(undefined);
      if (file) void task.run(async () => {
        if (file.size > 128 * 1024) throw Error('Key request exceeds 128 KiB.');
        const r = JSON.parse(await file.text());
        if (r?.format !== 'private-proposal-keys' || r.version !== 1 || r.chainId !== chainId || getAddress(r.democracy) !== getAddress(topic.democracy) || r.topic !== topic.id)
          throw Error('Open the original network, democracy and topic to import this request.');
        const plan = await creationKeys(client, chainId, topic, policy, address(r.proposer, 'proposer'), address(r.destination, 'destination'),
          hex(r.calldata, 'calldata'), uint(r.start, 'start block', 1n));
        if (plan.request.scope !== r.scope) throw Error('The requested keys do not match the current proposal, factory and voting schedule.');
        setImported(plan); return '';
      });
    }} /></label>
    {task.notice}{imported && <><p>Destination <code>{imported.request.destination}</code></p><details><summary>Exact calldata</summary><code>{imported.request.calldata}</code></details>
      <PrivateCreationKeys key={imported.request.scope} plan={imported} topic={topic} /></>}
  </details>;
}
