import { decodeFunctionData, encodeAbiParameters, encodePacked, keccak256, parseAbi, parseAbiItem, parseAbiParameters, stringToHex, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { factory } from './actions-ui/contracts.ts';
import { createManifestStore } from '../storage/manifest.ts';
import { parseParameterSignature } from '../storage/parameterSignature.ts';
import type { JsonValue, Manifest } from '../storage/manifest.ts';
import type { Deployment } from './config.ts';
import { same, shorten } from './model.ts';
import type { DemocracyItem, Directory, ProposalItem, TopicItem, TrustChoice } from './model.ts';

const spawn = parseAbiItem('event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)');
const entries = parseAbi([
  'event TopicCreated(bytes32 indexed topic,bytes32 indexed parent,bytes32 manifestHash)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)',
  'event ParameterChoices(address indexed approval,address destination,bytes4 selector,bytes32[] values,address[] tracks)',
  'event ParameterSelected(address indexed approval,bytes32 value)',
  'event ProposalSettled(address indexed approval,uint8 outcome)',
]);
const views = parseAbi([
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
  'function proposalAction(address) view returns (address destination,bytes data)',
  'function dataHash() view returns (bytes32)',
]);
type Store = ReturnType<typeof createManifestStore>;
const parameterDomain = keccak256(stringToHex('TopicDemocracy.ParameterProposal.v1'));

// Match DemocracyCore._createTracks. A fixed call cannot stand in for a list with the same selector.
function actionCommitments(item: ProposalItem, action: NonNullable<Manifest['action']>): [Address, Hex][] {
  const { topic, destination, data, values } = action;
  const { parameter, approval, veto } = item;
  if (item.action && (!same(destination, item.action.destination) || !same(data, item.action.data))) {
    throw Error('Manifest action differs from the on-chain action.');
  }
  if (!values && !parameter) {
    const hash = keccak256(encodePacked(['bytes32','address','bytes'], [topic, destination, data]));
    return [[approval, hash], [veto, hash]];
  }
  if (!parameter || !values || values.length !== parameter.tracks.length || values.length !== parameter.values.length ||
      values.some((value, i) => !same(value, parameter.values[i]))) {
    throw Error('Manifest parameter choices differ from the on-chain choices.');
  }
  if (action.signature && parseParameterSignature(action.signature).selector.toLowerCase() !== data.toLowerCase()) {
    throw Error('Manifest function signature differs from the on-chain selector.');
  }
  const hash = keccak256(encodeAbiParameters(parseAbiParameters('bytes32, bytes32, address, bytes4, bytes32[]'),
    [parameterDomain, topic, destination, data, values]));
  const expected: [Address, Hex][] = [[approval, hash], [veto, hash]];
  for (const [i, track] of parameter.tracks.entries()) {
    expected.push([track, keccak256(encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [hash, values[i]]))]);
  }
  return expected;
}

async function chunks<T>(start: bigint, head: bigint, read: (from: bigint, to: bigint) => Promise<T[]>): Promise<T[]> {
  const logs: T[] = [];
  let size = 1024n;
  while (start <= head) {
    const to = start + size - 1n < head ? start + size - 1n : head;
    try { logs.push(...await read(start, to)); }
    catch (err) { const attempted = to - start + 1n; if (attempted === 1n) throw err; size = attempted / 2n; continue; }
    start = to + 1n;
  }
  return logs;
}
async function batched<T, U>(values: T[], fn: (item: T) => Promise<U>) {
  const out: U[] = [];
  for (let i = 0; i < values.length; i += 12) out.push(...await Promise.all(values.slice(i, i + 12).map(fn)));
  return out;
}
type TopicKey = { democracy: Address; id: Hex; digest: Hex };
function checkContext(value: JsonValue | undefined, expected: string, field: string) {
  if (value !== undefined && (typeof value !== 'string' || !same(value, expected))) throw new Error('Manifest ' + field + ' differs from the chain.');
}
function checkPolicy(value: JsonValue | undefined, topic: TopicItem | undefined) {
  if (value === undefined) return;
  // Only these terms are immutable. Governance can later change factories and permissions.
  if (!topic || !value || typeof value !== 'object' || Array.isArray(value) ||
      value.stake !== topic.stake.toString() || value.quorum !== topic.quorum ||
      value.startDelay !== topic.startDelay.toString() || value.votingDelay !== topic.votingDelay.toString() ||
      value.tabulationDelay !== topic.tabulationDelay.toString()) {
    throw new Error('Manifest voting policy differs from the chain.');
  }
}
function checkRole(value: JsonValue | undefined, role: TrustChoice) {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.specialize !== role.specialize) throw new Error('Manifest delegation relationship differs from the launch.');
  checkContext(value.source, role.source, 'delegation source');
  checkContext(value.defaultDelegate, role.defaultDelegate, 'default delegate');
}
const logsFrom = (client: PublicClient, address: Address[], from: bigint, to: bigint) =>
  chunks(from, to, (fromBlock, toBlock) => client.getLogs({ address, events: entries, strict: true, fromBlock, toBlock }));

// Advance only after a complete range has been read. A changed checkpoint invalidates its descendants.
export class GovernanceIndex {
  private checkpoint?: { number: bigint; hash: Hex };
  private democracies: DemocracyItem[] = [];
  private keys: TopicKey[] = [];
  private proposals = new Map<string, ProposalItem>();
  private manifests = new Map<Hex, Manifest>();
  constructor(privateClient: PublicClient, config: Deployment, storage: Store) {
    this.client = privateClient; this.config = config; this.storage = storage;
  }
  private client: PublicClient;
  private config: Deployment;
  private storage: Store;

  async scan(): Promise<{ directory: Directory; head: bigint; hash: Hex; continued: boolean }> {
    const client = this.client;
    const block = await client.getBlock({ blockTag: 'latest' });
    const head = block.number;
    let valid = false;
    if (this.checkpoint && this.checkpoint.number <= head) {
      const previous = head === this.checkpoint.number ? block : await client.getBlock({ blockNumber: this.checkpoint.number });
      valid = previous.hash === this.checkpoint.hash;
    }
    const from = valid ? this.checkpoint!.number + 1n : BigInt(this.config.deploymentBlock);
    const democracies = valid ? this.democracies.slice() : [];
    const keys = valid ? this.keys.slice() : [];
    // Copy the index and replace changed entries so a failed scan cannot mutate the last snapshot.
    const byApproval = new Map(valid ? this.proposals : undefined);
    const launches = await chunks(from, head, (fromBlock, toBlock) => client.getLogs({ address: this.config.addresses.DemocracyFactory, event: spawn, strict: true, fromBlock, toBlock }));
    for (const log of launches) {
      const { democracy: address, parent, parentTopic, manifestHash: digest } = log.args;
      let launch: DemocracyItem['launch'];
      // Pruned transaction bodies and nested calls still have authoritative discovery logs and topic roots.
      const tx = await client.getTransaction({ hash: log.transactionHash }).catch(() => undefined);
      if (tx?.to && same(tx.to, this.config.addresses.DemocracyFactory) && tx.blockHash === log.blockHash) {
        const { args } = decodeFunctionData({ abi: factory, data: tx.input });
        const [from, topic, token, approval, veto] = args;
        if (same(from, parent) && topic === parentTopic && digest === args[8]) launch = { token, approval, veto, ...args[9] };
      }
      democracies.push({ address, parent, parentTopic, digest, launch, title: same(address, this.config.addresses.Democracy) ? 'Root democracy' : 'Democracy ' + shorten(address) });
      keys.push({ democracy: address, id: zeroHash, digest: zeroHash });
    }
    if (!democracies.some(d => same(d.address, this.config.addresses.Democracy))) throw new Error('The configured root was not found. Check the factory address and deployment block.');
    const logs: Awaited<ReturnType<typeof logsFrom>> = [];
    for (let i = 0; i < democracies.length; i += 32) {
      logs.push(...await logsFrom(client, democracies.slice(i, i + 32).map(d => d.address), from, head));
    }
    for (const log of logs) {
      if (log.eventName === 'TopicCreated') {
        keys.push({ democracy: log.address, id: log.args.topic, digest: log.args.manifestHash });
        continue;
      }
      const { approval } = log.args;
      const key = (log.address + '/' + approval).toLowerCase();
      if (log.eventName === 'ProposalCreated') {
        const { topic, veto, manifestHash: digest } = log.args;
        byApproval.set(key, { democracy: log.address, creationBlockHash: log.blockHash, topic, approval, veto, digest,
          title: 'Proposal ' + shorten(approval), verified: false });
        continue;
      }
      const item = byApproval.get(key);
      if (!item) continue;
      if (log.eventName === 'ParameterChoices') {
        const { destination, selector, values, tracks } = log.args;
        byApproval.set(key, { ...item, action: { destination, data: selector }, parameter: { values, tracks } });
      } else if (log.eventName === 'ParameterSelected' && item.parameter) {
        byApproval.set(key, { ...item, parameter: { ...item.parameter, selected: log.args.value } });
      } else if (log.eventName === 'ProposalSettled') {
        byApproval.set(key, { ...item, settled: log.args.outcome });
      }
    }
    const proposals = [...byApproval.values()];
    const topics: TopicItem[] = await batched(keys, async key => {
      const info = await client.readContract({ address: key.democracy, abi: views, functionName: 'topicInfo', args: [key.id], blockNumber: head });
      return { ...key, title: key.id === zeroHash ? 'Root topic' : 'Topic ' + shorten(key.id), parent: info.parent, approveDelegation: info.approveDelegation, vetoDelegation: info.vetoDelegation,
        stake: info.stakeValue, quorum: info.quorum, startDelay: info.startBlockDelay, votingDelay: info.votingBlockDelay, tabulationDelay: info.tabulationBlockDelay, proposalFactory: info.proposalFactory };
    });
    await batched(proposals.filter(p => p.settled === undefined && !p.action), async p => {
      const [destination, data] = await client.readContract({ address: p.democracy, abi: views, functionName: 'proposalAction', args: [p.approval], blockNumber: head });
      p.action = { destination, data };
    });
    if ((await client.getBlock({ blockNumber: head })).hash !== block.hash) throw new Error('Chain reorganized during sync. Refresh to retry.');
    this.checkpoint = { number: head, hash: block.hash }; this.democracies = democracies; this.keys = keys; this.proposals = byApproval;
    const roots = new Map(topics.filter(t => t.id === zeroHash).map(t => [t.democracy, t]));
    const directory = { democracies: democracies.map(d => ({ ...d, rootTopic: roots.get(d.address) })), topics, proposals };
    return { directory, head, hash: block.hash, continued: valid };
  }
  async enrich<T extends DemocracyItem | TopicItem | ProposalItem>(item: T, kind: Manifest['kind']): Promise<T> {
      if (item.digest === zeroHash) return item;
      try {
        const manifest = this.manifests.get(item.digest) ?? await this.storage.read(item.digest);
        this.manifests.set(item.digest, manifest);
        if (manifest.chainId !== this.config.chainId || manifest.kind !== kind) throw new Error('Manifest has a different chain or record type.');
        const context = manifest.context ?? {};
        if ('democracy' in item) checkContext(context.democracy, item.democracy, 'democracy');
        if ('parentTopic' in item) {
          checkContext(context.parent, item.parent, 'parent');
          checkContext(context.parentTopic, item.parentTopic, 'parent topic');
          checkPolicy(context.policy, item.rootTopic);
          if (item.launch) {
            checkContext(context.token, item.launch.token, 'launch token');
            checkContext(context.bondAsset, item.launch.bondAsset ?? zeroAddress, 'configured bond asset');
            checkContext(context.proposalFactory, item.launch.proposalFactory ?? zeroAddress, 'configured proposal factory');
            checkRole(context.approval, item.launch.approval); checkRole(context.veto, item.launch.veto);
          }
        }
        if ('id' in item) {
          checkContext(context.topic, item.id, 'topic');
          checkContext(context.parent, item.parent, 'parent');
          checkPolicy(context.policy, item);
        }
        if ('approval' in item) {
          checkContext(context.topic, item.topic, 'topic');
          const a = manifest.action;
          if (!a || !same(a.topic, item.topic)) throw new Error('Manifest action references a different topic.');
          const expected = actionCommitments(item, a);
          await Promise.all(expected.map(async ([address, hash]) => {
            const actual = await this.client.readContract({ address, abi: views, functionName: 'dataHash' });
            if (actual !== hash) throw Error('Manifest action differs from the on-chain action.');
          }));
          return { ...item, title: manifest.title, manifest, action: a, verified: true };
        }
        return { ...item, title: manifest.title, manifest };
      } catch (e) {
        return { ...item, manifest: undefined, ...('approval' in item ? { verified: false } : {}), metadataError: e instanceof Error ? e.message : 'Manifest unavailable.' };
      }
  }
  async hydrate(directory: Directory): Promise<Directory> {
    const [democracies, topics, proposals] = await Promise.all([
      batched(directory.democracies, i => this.enrich(i, 'democracy')),
      batched(directory.topics, i => this.enrich(i, 'topic')), batched(directory.proposals, i => this.enrich(i, 'proposal')),
    ]);
    return { democracies, topics, proposals };
  }
}
