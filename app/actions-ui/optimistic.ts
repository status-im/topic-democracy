import { parseAbi, zeroAddress, zeroHash, type Address, type PublicClient } from 'viem';
import { tallyKeys } from '../../utils/referenceTally.ts';
import { tokenAbi, unsupportedRead } from './contracts.ts';

export const optimisticAbi = parseAbi([
  'function reviewBlocks() view returns (uint256)', 'function responseBlocks() view returns (uint256)', 'function treasury() view returns (address)',
  'function collateral() view returns (address)', 'function assertionBond() view returns (uint256)',
  'function challengeBond() view returns (uint256)', 'function recoveryBlock() view returns (uint256)',
  'function phase() view returns (uint8)', 'function claimId() view returns (bytes32)', 'function snapshotHash() view returns (bytes32)',
  'function assertedTotals(uint256) view returns (uint256)', 'function evidence() view returns (string)',
  'function asserter() view returns (address)', 'function challenger() view returns (address)',
  'function assertionReviewer() view returns (address)', 'function challengeReviewer() view returns (address)',
  'function reviewEnd() view returns (uint256)', 'function responseEnd() view returns (uint256)',
  'function credits(address) view returns (uint256)', 'function assertTally(uint256[6],string,address) payable',
  'function challengeTally(bytes32,address) payable', 'function resolveRecount()', 'function expireAssertion()',
  'function withdrawBond(address)'
]);

export const Phase = { Open: 0, Asserted: 1, Challenged: 2, EvidenceRequired: 3, Accepted: 4, Proven: 5, Recounted: 6 } as const;
export const packedTallyRetryBlocks = 7200n;
export const phaseNames = ['Awaiting tally', 'Assertion under review', 'Assertion challenged', 'Proof or recount required',
  'Accepted after review', 'Validity proof accepted', 'On-chain recount accepted'];
const tallyLabels = { approve: 'Approve', reject: 'Reject', conflict: 'Conflict', blank: 'Blank', unrepresented: 'Unrepresented', eligibleWeight: 'Eligible weight' };
export const totalNames = tallyKeys.map(key => tallyLabels[key]);
export type DisputePolicy = NonNullable<Awaited<ReturnType<typeof readDisputePolicy>>>;
export type OptimisticPolicy = NonNullable<Awaited<ReturnType<typeof readOptimisticPolicy>>>;
export type OptimisticState = Awaited<ReturnType<typeof readOptimisticState>>;

export function isTallyOpen(phase: number) {
  return phase === Phase.Open || phase === Phase.Asserted || phase === Phase.Challenged || phase === Phase.EvidenceRequired;
}

export function expiredClaim(state: OptimisticState, policy: OptimisticPolicy, head: bigint) {
  return !!state.claim && ((state.phase === Phase.Challenged && head > state.claim.responseEnd) ||
    (state.phase === Phase.Asserted && head >= policy.recoveryBlock));
}

export function lastAssertionBlock(state: OptimisticState, policy: OptimisticPolicy, end: bigint) {
  const cutoff = policy.recoveryBlock - policy.reviewBlocks - policy.responseBlocks - 1n;
  return state.snapshotHash === zeroHash && end + 256n < cutoff ? end + 256n : cutoff;
}

export function optimisticStatus(state: OptimisticState, policy: OptimisticPolicy, head: bigint, end: bigint) {
  if (state.phase === Phase.Open && head >= lastAssertionBlock(state, policy, end)) {
    return state.snapshotHash === zeroHash && head >= end + 256n
      ? 'Snapshot unavailable · recount required' : 'Posting closed · proof or recount required';
  }
  if (expiredClaim(state, policy, head)) return 'Assertion expired · proof or recount required';
  if (state.phase === Phase.Asserted && state.claim && head >= state.claim.reviewEnd) return 'Review closed · awaiting finalization';
  return phaseNames[state.phase];
}

export async function readDisputePolicy(client: PublicClient, address: Address, blockNumber: bigint) {
  const query = { address, abi: optimisticAbi, blockNumber };
  const reviewBlocks = await client.readContract({ ...query, functionName: 'reviewBlocks' }).catch(unsupportedRead);
  if (reviewBlocks === undefined) return undefined;
  const [responseBlocks, collateral, assertionBond, challengeBond, treasury] = await Promise.all([
    client.readContract({ ...query, functionName: 'responseBlocks' }), client.readContract({ ...query, functionName: 'collateral' }),
    client.readContract({ ...query, functionName: 'assertionBond' }), client.readContract({ ...query, functionName: 'challengeBond' }),
    client.readContract({ ...query, functionName: 'treasury' })
  ]);
  return { reviewBlocks, responseBlocks, collateral, assertionBond, challengeBond, treasury };
}

export async function readOptimisticPolicy(client: PublicClient, address: Address, blockNumber: bigint) {
  const policy = await readDisputePolicy(client, address, blockNumber);
  if (!policy) return undefined;
  const recoveryBlock = await client.readContract({ address, abi: optimisticAbi, functionName: 'recoveryBlock', blockNumber });
  return { ...policy, recoveryBlock };
}

export async function readOptimisticState(client: PublicClient, address: Address, blockNumber: bigint, policy: OptimisticPolicy, account?: Address) {
  const query = { address, abi: optimisticAbi, blockNumber };
  const [phase, id, snapshotHash, credit, allowance] = await Promise.all([
    client.readContract({ ...query, functionName: 'phase' }), client.readContract({ ...query, functionName: 'claimId' }),
    client.readContract({ ...query, functionName: 'snapshotHash' }),
    account ? client.readContract({ ...query, functionName: 'credits', args: [account] }) : 0n,
    account && policy.collateral !== zeroAddress ?
      client.readContract({ address: policy.collateral, abi: tokenAbi, functionName: 'allowance', args: [account, address], blockNumber }) : 0n
  ]);
  if (id === zeroHash) return { phase, credit, allowance, snapshotHash, claim: undefined };
  const [totals, evidence, asserter, challenger, reviewEnd, responseEnd, assertionReviewer, challengeReviewer] = await Promise.all([
    Promise.all(totalNames.map((_, i) => client.readContract({ ...query, functionName: 'assertedTotals', args: [BigInt(i)] }))),
    client.readContract({ ...query, functionName: 'evidence' }), client.readContract({ ...query, functionName: 'asserter' }),
    client.readContract({ ...query, functionName: 'challenger' }), client.readContract({ ...query, functionName: 'reviewEnd' }),
    client.readContract({ ...query, functionName: 'responseEnd' }),
    client.readContract({ ...query, functionName: 'assertionReviewer' }), client.readContract({ ...query, functionName: 'challengeReviewer' })
  ]);
  return { phase, credit, allowance, snapshotHash, claim: { id, totals, evidence, asserter, challenger, reviewEnd, responseEnd, assertionReviewer, challengeReviewer } };
}
