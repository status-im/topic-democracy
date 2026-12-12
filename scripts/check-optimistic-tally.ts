import { readFile } from 'node:fs/promises';
import { createPublicClient, getAddress, http, zeroHash, type Address, type PublicClient } from 'viem';
import { optimisticStatus, Phase, readOptimisticPolicy, readOptimisticState } from '../app/actions-ui/optimistic.ts';
import { tallyKeys } from '../utils/referenceTally.ts';
import { exportElection } from './export-election.ts';

/** Independently replay the public election. Read the assertion after the replay, at one canonical block. */
export async function checkOptimisticTally(client: PublicClient, track: Address, holders?: Address[]) {
  const { election, report } = await exportElection(client, track, holders);
  const head = await client.getBlock({ blockTag: 'latest' });
  const policy = await readOptimisticPolicy(client, track, head.number);
  if (!policy) throw Error('This track does not expose an optimistic tally policy.');
  const state = await readOptimisticState(client, track, head.number, policy);
  const { claim, snapshotHash } = state;
  if (snapshotHash !== zeroHash && snapshotHash !== report.blockHash) throw Error('The assertion and recount use different closing blocks.');
  if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash ||
      (await client.getBlock({ blockNumber: BigInt(election.close) })).hash !== report.blockHash) throw Error('Chain reorganized during comparison. Retry.');
  return {
    chainId: election.chainId, track, block: head.number, closingHash: report.blockHash, claimId: claim?.id ?? null,
    phase: optimisticStatus(state, policy, head.number, BigInt(election.close)), storedPhase: state.phase, policy,
    reviewEnd: claim?.reviewEnd ?? 0n, responseEnd: claim?.responseEnd ?? 0n,
    canChallengeNextBlock: state.phase === Phase.Asserted && !!claim && head.number < claim.reviewEnd,
    expected: Object.fromEntries(tallyKeys.map(k => [k, report[k]])),
    claimed: claim ? Object.fromEntries(tallyKeys.map((k, i) => [k, claim.totals[i]])) : null,
    matches: claim ? tallyKeys.every((k, i) => report[k] === claim.totals[i]) : null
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
