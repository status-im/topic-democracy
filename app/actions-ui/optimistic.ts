import { parseAbi, zeroAddress, zeroHash, type Address, type PublicClient } from 'viem';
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
  'function credits(address) view returns (uint256)', 'function assertTally(uint256[5],string,address) payable',
  'function challengeTally(bytes32,address) payable', 'function resolveRecount()', 'function expireAssertion()',
  'function withdrawBond(address)'
]);

export const Phase = { Open: 0, Asserted: 1, Challenged: 2, EvidenceRequired: 3, Accepted: 4, Proven: 5, Recounted: 6 } as const;
export const phaseNames = ['Awaiting tally', 'Assertion under review', 'Assertion challenged', 'Proof or recount required',
  'Accepted after review', 'Validity proof accepted', 'On-chain recount accepted'];
export const totalNames = ['Approve', 'Reject', 'Conflict', 'Unrepresented', 'Eligible weight'] as const;
export type OptimisticPolicy = NonNullable<Awaited<ReturnType<typeof readOptimisticPolicy>>>;
export type OptimisticState = Awaited<ReturnType<typeof readOptimisticState>>;

export function expiredClaim(state: OptimisticState, policy: OptimisticPolicy, head: bigint) {
  return !!state.claim && ((state.phase === Phase.Challenged && head > state.claim.responseEnd) ||
    (state.phase === Phase.Asserted && head >= policy.recoveryBlock));
}

export function optimisticStatus(state: OptimisticState, policy: OptimisticPolicy, head: bigint) {
  if (expiredClaim(state, policy, head)) return 'Assertion expired · proof or recount required';
  if (state.phase === Phase.Asserted && state.claim && head >= state.claim.reviewEnd) return 'Review closed · awaiting finalization';
  return phaseNames[state.phase];
}

export async function readOptimisticPolicy(client: PublicClient, address: Address, blockNumber: bigint) {
  const query = { address, abi: optimisticAbi, blockNumber };
  const reviewBlocks = await client.readContract({ ...query, functionName: 'reviewBlocks' }).catch(unsupportedRead);
  if (reviewBlocks === undefined) return undefined;
  const [responseBlocks, collateral, assertionBond, challengeBond, recoveryBlock, treasury] = await Promise.all([
    client.readContract({ ...query, functionName: 'responseBlocks' }), client.readContract({ ...query, functionName: 'collateral' }),
    client.readContract({ ...query, functionName: 'assertionBond' }), client.readContract({ ...query, functionName: 'challengeBond' }),
    client.readContract({ ...query, functionName: 'recoveryBlock' }), client.readContract({ ...query, functionName: 'treasury' })
  ]);
  return { reviewBlocks, responseBlocks, collateral, assertionBond, challengeBond, recoveryBlock, treasury };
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
