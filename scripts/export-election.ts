import { readFile, writeFile } from 'node:fs/promises';
import { createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseAbiItem, parseAbiParameters, sha256, zeroAddress } from 'viem';
import type { Address, PublicClient } from 'viem';
import { legacyTrackFallback } from '../utils/legacyTrack.ts';
import { MAX_QUORUM_EXCEPTIONS } from '../app/model.ts';
import { allocateWeight, key, replayInbox, tallyKeys, type Election, type InboxEntry } from '../utils/referenceTally.ts';

const rules = parseAbi([
  'function voteBlockEnd() view returns (uint256)', 'function blockStart() view returns (uint256)',
  'function token() view returns (address)', 'function tallySource() view returns (address)',
  'function delegation() view returns (address)', 'function dataHash() view returns (bytes32)',
  'function quorum() view returns (uint8)', 'function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)',
  'function inboxDigest() view returns (bytes32)', 'function inboxCount() view returns (uint256)', 'function batchCount() view returns (uint256)',
  'function enrolledCount() view returns (uint256)', 'function enrolled(address) view returns (bool)'
]);
const inboxEvents = parseAbi([
  'event BallotBatch(uint256 indexed batch,bytes32 indexed bodyHash,bytes records)',
  'event Voted(uint8 indexed vote,address voter)', 'event HolderEnrolled(address indexed holder)'
]);
const weight = parseAbi([
  'function quorumExceptions() view returns (address[])',
  'function asset() view returns (address)',
  'function balanceOfAt(address,uint256) view returns (uint256)', 'function totalSupplyAt(uint256) view returns (uint256)',
  'function creationBlock() view returns (uint256)', 'function parentToken() view returns (address)',
  'function parentSnapShotBlock() view returns (uint256)', 'function delegatedToAt(address,uint256) view returns (address)'
]);
const transfer = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 value)');

async function* logRanges<T>(from: bigint, to: bigint, read: (from: bigint, to: bigint) => Promise<T[]>) {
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

async function closingSupply(client: PublicClient, track: Address, assetSource: Address, tallySource: Address, close: bigint) {
  const source = { address: assetSource, abi: weight, account: track, blockNumber: close };
  const supply = await client.readContract({ ...source, functionName: 'totalSupplyAt', args: [close] });
  if (tallySource === assetSource) return supply;

  // The track's cache is populated only after close. Reproduce its deductions with one
  // historical call per owner so deep MiniMe ancestry cannot exhaust a single call's gas.
  const owners = await client.readContract({ ...source, address: track, functionName: 'quorumExceptions' });
  if (!owners.length || owners.length > MAX_QUORUM_EXCEPTIONS || owners.includes(zeroAddress) || new Set(owners.map(key)).size !== owners.length) {
    throw Error('Invalid quorum exceptions on filtered track');
  }
  const balances = await Promise.all(owners.map(owner =>
    client.readContract({ ...source, functionName: 'balanceOfAt', args: [owner, close] })));
  const excluded = balances.reduce((sum, value) => sum + value, 0n);
  if (excluded > supply) throw Error('Excluded balances exceed the reported supply at closing');
  return supply - excluded;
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
  const [chainId, start, assetSource, reportedSource, delegation, action, quorum, enrolled, pinned, digest, count, batches] = await Promise.all([
    client.getChainId(), client.readContract({ ...query, functionName: 'blockStart' }),
    client.readContract({ ...query, functionName: 'token' }),
    client.readContract({ ...query, functionName: 'tallySource' }).catch(error => legacyTrackFallback(client, query, error)),
    client.readContract({ ...query, functionName: 'delegation' }),
    client.readContract({ ...query, functionName: 'dataHash' }), client.readContract({ ...query, functionName: 'quorum' }),
    client.readContract({ ...query, functionName: 'enrollmentRequired' }), client.readContract({ ...query, functionName: 'pinnedSource' }),
    client.readContract({ ...query, functionName: 'inboxDigest' }), client.readContract({ ...query, functionName: 'inboxCount' }),
    client.readContract({ ...query, functionName: 'batchCount' })
  ]);
  // Discover holders on the original asset. The journal and guest use the track itself as
  // the weight source when it filters a frozen list of quorum exceptions.
  const tallySource = reportedSource ?? assetSource;
  if ((!enrolled || pinned !== zeroAddress) && pinned !== assetSource) throw Error('Track is not configured for this weight source');
  if (tallySource !== assetSource && key(tallySource) !== key(track)) throw Error('Unexpected tally source');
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
  if (enrolled && BigInt(enrolledHolders.size) !== await client.readContract({ ...query, functionName: 'enrolledCount' })) throw Error('Incomplete enrollment history');
  const candidates = enrolled ? enrolledHolders : suggestions ? new Set(suggestions.map(a => key(getAddress(a)))) : await discoverHolders(client, assetSource, close);
  const balances = new Map<Address, bigint>();
  const snapshot = { abi: weight, account: track, blockNumber: close };
  await visit([...candidates], async holder => {
    if (enrolled && !await client.readContract({ ...query, functionName: 'enrolled', args: [holder] })) throw Error('Unexpected enrolled holder');
    const value = await client.readContract({ ...snapshot, address: tallySource, functionName: 'balanceOfAt', args: [holder, close] });
    if (enrolled || value > 0n) balances.set(holder, value);
  });
  const holders = [...balances.keys()].sort(), edges = new Map<Address, Address>();
  let frontier = holders.filter(a => balances.get(a)! > 0n && !replay.choices.has(a));
  while (frontier.length) {
    const next = new Set<Address>();
    await visit(frontier, async node => {
      const dest = key(await client.readContract({ ...snapshot, address: delegation, functionName: 'delegatedToAt', args: [node, close] }));
      edges.set(node, dest); next.add(dest);
    });
    frontier = [...next].filter(node => !edges.has(node) && !replay.choices.has(node));
  }
  const supply = !enrolled || quorum !== 2 ? await closingSupply(client, track, assetSource, tallySource, close) : undefined;
  const eligible = enrolled ? [...balances.values()].reduce((sum, v) => sum + v, 0n) : supply!;
  const totals = allocateWeight(balances, edges, replay.choices, eligible);
  const approved = quorum === 2 ? totals.approve > totals.reject : totals.approve > (quorum === 0 ? (3n * supply!) / 5n : supply! / 2n);
  const journalDigest = sha256(encodeAbiParameters(
    parseAbiParameters('uint256,address,bytes32,address,address,uint256,bytes32,bytes32,uint256,uint256,uint256[5]'),
    [BigInt(chainId), track, action, tallySource, delegation, close, blockHash, digest, count, BigInt(quorum),
      tallyKeys.map(k => totals[k]) as [bigint, bigint, bigint, bigint, bigint]]
  ));
  if ((await client.getBlock({ blockNumber: close })).hash !== blockHash) throw Error('Closing block reorganized during export. Retry.');
  const election: Election = { chainId, track, action, token: tallySource, delegation, close: height, quorum, inbox, holders, nodes: [...edges.keys()].sort() };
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
