import { readFile } from 'node:fs/promises';
import { createPublicClient, getAddress, http, zeroHash, type Address, type PublicClient } from 'viem';
import { optimisticAbi, Phase, phaseNames } from '../app/actions-ui/optimistic.ts';
import { exportElection } from './export-election.ts';

const buckets = ['approve', 'reject', 'conflict', 'unrepresented', 'eligibleWeight'] as const;

/** Independently replay the public election. Read the assertion after the replay, at one canonical block. */
export async function checkOptimisticTally(client: PublicClient, track: Address, holders?: Address[]) {
  const { election, report } = await exportElection(client, track, holders);
  const head = await client.getBlock({ blockTag: 'latest' });
  const query = { address: track, abi: optimisticAbi, blockNumber: head.number };
  const [id, phase, pinned, reviewEnd, responseEnd, claimed] = await Promise.all([
    client.readContract({ ...query, functionName: 'claimId' }), client.readContract({ ...query, functionName: 'phase' }),
    client.readContract({ ...query, functionName: 'snapshotHash' }), client.readContract({ ...query, functionName: 'reviewEnd' }),
    client.readContract({ ...query, functionName: 'responseEnd' }),
    Promise.all(buckets.map((_, i) => client.readContract({ ...query, functionName: 'assertedTotals', args: [BigInt(i)] })))
  ]);
  if (pinned !== zeroHash && pinned !== report.blockHash) throw Error('The assertion and recount use different closing blocks.');
  if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash ||
      (await client.getBlock({ blockNumber: BigInt(election.close) })).hash !== report.blockHash) throw Error('Chain reorganized during comparison. Retry.');
  const hasClaim = id !== zeroHash;
  return {
    chainId: election.chainId, track, block: head.number, closingHash: report.blockHash, claimId: hasClaim ? id : null,
    phase: phaseNames[phase], reviewEnd, responseEnd, canChallengeNextBlock: phase === Phase.Asserted && head.number < reviewEnd,
    expected: Object.fromEntries(buckets.map(k => [k, report[k]])),
    claimed: hasClaim ? Object.fromEntries(buckets.map((k, i) => [k, claimed[i]])) : null,
    matches: hasClaim ? buckets.every((k, i) => report[k] === claimed[i]) : null
  };
}

if (import.meta.main) {
  const [rpc, address, path] = process.argv.slice(2);
  if (!rpc || !address) throw Error('Usage: npm run tally:check -- RPC TRACK [holder-candidates.json]');
  const candidates: unknown = path ? JSON.parse(await readFile(path, 'utf8')) : undefined;
  if (candidates !== undefined && !Array.isArray(candidates)) throw Error('Expected an array of holder addresses.');
  const client = createPublicClient({ transport: http(rpc), cacheTime: 0 });
  const result = await checkOptimisticTally(client, getAddress(address), candidates?.map(a => getAddress(a)));
  console.log(JSON.stringify(result, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
  if (result.matches === false) process.exitCode = 2;
}
