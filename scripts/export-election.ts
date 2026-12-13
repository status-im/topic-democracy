import { readFile, writeFile } from 'node:fs/promises';
import { createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseAbiItem, parseAbiParameters, sha256, zeroAddress } from 'viem';
import type { Address, PublicClient } from 'viem';
import { allocateWeight, key, replayInbox, tallyKeys, type Election, type InboxEntry } from '../utils/referenceTally.ts';

export const rules = parseAbi([
  'function voteBlockEnd() view returns (uint256)', 'function blockStart() view returns (uint256)',
  'function token() view returns (address)', 'function delegation() view returns (address)', 'function dataHash() view returns (bytes32)',
  'function quorum() view returns (uint8)', 'function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)',
  'function inboxDigest() view returns (bytes32)', 'function inboxCount() view returns (uint256)', 'function batchCount() view returns (uint256)',
  'function enrolledCount() view returns (uint256)', 'function enrolled(address) view returns (bool)'
]);
const inboxEvents = parseAbi([
  'event BallotBatch(uint256 indexed batch,bytes32 indexed bodyHash,bytes records)',
  'event Voted(uint8 indexed vote,address voter)', 'event HolderEnrolled(address indexed holder)'
]);
const weight = parseAbi([
  'function asset() view returns (address)',
  'function balanceOfAt(address,uint256) view returns (uint256)', 'function totalSupplyAt(uint256) view returns (uint256)',
  'function creationBlock() view returns (uint256)', 'function parentToken() view returns (address)',
  'function parentSnapShotBlock() view returns (uint256)', 'function delegatedToAt(address,uint256) view returns (address)'
]);
const transfer = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');

export async function* logRanges<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<T[]>) {
  let size = 4096n;
  while (from <= to) {
    const last = from + size - 1n < to ? from + size - 1n : to;
    let logs;
    try { logs = await read(from, last); }
    catch (error) { if (last === from) throw error; size = (last - from + 1n) / 2n; continue; }
    yield* logs;
    from = last + 1n;
  }
}

async function collectTransfers(client: PublicClient, asset: Address, first: bigint, last: bigint, candidates: Set<Address>) {
  for await (const log of logRanges(first, last, (fromBlock, toBlock) => client.getLogs({
    address: asset, event: transfer, fromBlock, toBlock, strict: true
  }))) {
    candidates.add(key(log.args.from)); candidates.add(key(log.args.to));
  }
}

async function miniMeCandidates(client: PublicClient, token: Address, close: bigint) {
  const candidates = new Set<Address>(), ancestors = new Set<Address>();
  let asset = token, last = close;
  while (asset !== zeroAddress) {
    if (ancestors.has(asset)) throw Error('Cyclic MiniMe token ancestry');
    ancestors.add(asset);
    const query = { address: asset, abi: weight, blockNumber: close };
    const [first, parent, snapshot] = await Promise.all([
      client.readContract({ ...query, functionName: 'creationBlock' }), client.readContract({ ...query, functionName: 'parentToken' }),
      client.readContract({ ...query, functionName: 'parentSnapShotBlock' })
    ]);
    await collectTransfers(client, asset, first, last, candidates);
    asset = key(parent);
    if (snapshot < last) last = snapshot;
  }
  return candidates;
}

async function discoverHolders(client: PublicClient, source: Address, close: bigint) {
  let underlying: Address;
  try { underlying = await client.readContract({ address: source, abi: weight, functionName: 'asset', blockNumber: close }); }
  catch { return miniMeCandidates(client, source, close); }
  // Skip empty chain history before the token existed. Logs supply candidates; closing supply proves coverage.
  let first = 0n, last = close;
  while (first < last) {
    const mid = (first + last) / 2n;
    const code = await client.getCode({ address: underlying, blockNumber: mid });
    if (code && code !== '0x') last = mid;
    else first = mid + 1n;
  }
  const holders = new Set<Address>();
  await collectTransfers(client, underlying, first, close, holders);
  return holders;
}

async function visit<T>(items: readonly T[], fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 24) await Promise.all(items.slice(i, i + 24).map(fn));
}

type Snapshot = { track: Address; token: Address; delegation: Address; close: bigint; enrolled: boolean; quorum: number };
/** An encrypted election walks every reachable edge so its public RPC access pattern is independent of private participation. */
export async function closingElectorate(client: PublicClient, snapshotPolicy: Snapshot, enrolledHolders: Set<Address>,
  suggestions?: readonly Address[], participants?: ReadonlyMap<Address, unknown>) {
  const { track, token, delegation, close, enrolled, quorum } = snapshotPolicy;
  const query = { abi: rules, address: track, blockNumber: close };
  if (enrolled && BigInt(enrolledHolders.size) !== await client.readContract({ ...query, functionName: 'enrolledCount' })) throw Error('Incomplete enrollment history');
  const candidates = enrolled ? enrolledHolders : suggestions ? new Set(suggestions.map(a => key(getAddress(a)))) : await discoverHolders(client, token, close);
  const balances = new Map<Address, bigint>();
  const snapshot = { abi: weight, account: track, blockNumber: close };
  await visit([...candidates], async holder => {
    if (enrolled && !await client.readContract({ ...query, functionName: 'enrolled', args: [holder] })) throw Error('Unexpected enrolled holder');
    const value = await client.readContract({ ...snapshot, address: token, functionName: 'balanceOfAt', args: [holder, close] });
    if (enrolled || value > 0n) balances.set(holder, value);
  });
  const holders = [...balances.keys()].sort(), edges = new Map<Address, Address>();
  let frontier = holders.filter(a => balances.get(a)! > 0n && !participants?.has(a));
  while (frontier.length) {
    const next = new Set<Address>();
    await visit(frontier, async node => {
      const dest = key(await client.readContract({ ...snapshot, address: delegation, functionName: 'delegatedToAt', args: [node, close] }));
      edges.set(node, dest); next.add(dest);
    });
    frontier = [...next].filter(node => !edges.has(node) && !participants?.has(node));
  }
  const supply = !enrolled || quorum !== 2 ? await client.readContract({ ...snapshot, address: token, functionName: 'totalSupplyAt', args: [close] }) : undefined;
  const eligible = [...balances.values()].reduce((sum, balance) => sum + balance, 0n);
  if (!enrolled && eligible !== supply) throw Error('Incomplete electorate: holder balances do not cover the closing supply.');
  return { balances, holders, edges, eligible, supply };
}

export async function exportElection(client: PublicClient, track: Address, suggestions?: readonly Address[]) {
  const contract = { abi: rules, address: track };
  const close = await client.readContract({ ...contract, functionName: 'voteBlockEnd' });
  // A mined closing block already includes its last votes. Waiting for another
  // block would consume the only posting slot on some existing optimistic tracks.
  if (await client.getBlockNumber({ cacheTime: 0 }) < close) throw Error('The voting window has not closed');
  const height = Number(close);
  if (!Number.isSafeInteger(height)) throw Error('Unsupported closing height');
  const blockHash = (await client.getBlock({ blockNumber: close })).hash;
  const query = { ...contract, blockNumber: close };
  const [chainId, start, token, delegation, action, quorum, enrolled, pinned, digest, count, batches] = await Promise.all([
    client.getChainId(), client.readContract({ ...query, functionName: 'blockStart' }),
    client.readContract({ ...query, functionName: 'token' }), client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'dataHash' }), client.readContract({ ...query, functionName: 'quorum' }),
    client.readContract({ ...query, functionName: 'enrollmentRequired' }), client.readContract({ ...query, functionName: 'pinnedSource' }),
    client.readContract({ ...query, functionName: 'inboxDigest' }), client.readContract({ ...query, functionName: 'inboxCount' }),
    client.readContract({ ...query, functionName: 'batchCount' })
  ]);
  if ((!enrolled || pinned !== zeroAddress) && pinned !== token) throw Error('Track is not configured for this weight source');
  const inbox: InboxEntry[] = [], enrolledHolders = new Set<Address>();
  let nextBatch = 0n;
  for await (const log of logRanges(start, close, async (fromBlock, toBlock) => {
    const logs = await client.getLogs({ address: track, events: inboxEvents, fromBlock, toBlock, strict: true });
    return logs.sort((a, b) => a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex);
  })) {
    if (log.eventName === 'BallotBatch') {
      if (log.args.batch !== nextBatch++ || keccak256(log.args.records) !== log.args.bodyHash) throw Error('Missing or mismatched packed batch');
      inbox.push({ batch: log.args.records });
    } else if (log.eventName === 'Voted') inbox.push({ direct: { voter: log.args.voter, choice: log.args.vote } });
    else enrolledHolders.add(key(log.args.holder));
  }
  const replay = await replayInbox(chainId, track, inbox);
  if (replay.digest !== digest || replay.count !== count || nextBatch !== batches) throw Error('Reconstructed inbox does not match the sealed track');
  const { balances, holders, edges, eligible, supply } = await closingElectorate(client,
    { track, token, delegation, close, enrolled, quorum }, enrolledHolders, suggestions, replay.choices);
  const totals = allocateWeight(balances, edges, replay.choices, eligible);
  const approved = quorum === 2 ? totals.approve > totals.reject : totals.approve > (quorum === 0 ? (3n * supply!) / 5n : supply! / 2n);
  const journalDigest = sha256(encodeAbiParameters(
    parseAbiParameters('uint256,address,bytes32,address,address,uint256,bytes32,bytes32,uint256,uint256,uint256[5]'),
    [BigInt(chainId), track, action, token, delegation, close, blockHash, digest, count, BigInt(quorum),
      tallyKeys.map(k => totals[k]) as [bigint, bigint, bigint, bigint, bigint]]
  ));
  if ((await client.getBlock({ blockNumber: close })).hash !== blockHash) throw Error('Closing block reorganized during export. Retry.');
  const election: Election = { chainId, track, action, token, delegation, close: height, quorum, inbox, holders, nodes: [...edges.keys()].sort() };
  return { election, report: { blockHash, enrolled, digest, journalDigest, count, batches, voters: replay.choices.size, eligibleHolders: holders.length,
    nodes: edges.size, ...totals, supply, approved } };
}

if (import.meta.main) {
  const [rpc, track, output, candidates] = process.argv.slice(2);
  if (!rpc || !track || !output) throw Error('Usage: node scripts/export-election.ts RPC TRACK election.json|--recount [holders.json]');
  const suggestions: unknown = candidates ? JSON.parse(await readFile(candidates, 'utf8')) : undefined;
  if (suggestions !== undefined && (!Array.isArray(suggestions) || suggestions.some(a => typeof a !== 'string'))) throw Error('Expected a JSON array of holder addresses');
  const client = createPublicClient({ transport: http(rpc), cacheTime: 0 });
  const { election, report } = await exportElection(client, getAddress(track), suggestions as Address[] | undefined);
  if (output !== '--recount') {
    await writeFile(output, JSON.stringify(election) + '\n');
  }
  console.log(JSON.stringify(report, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
}
