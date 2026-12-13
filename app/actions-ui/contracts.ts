import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, hashTypedData, parseAbi, type Address, type PublicClient } from 'viem';
import { ballot, Blank } from '../../utils/signedVote.ts';

// An optional ABI probe may revert or return no data. Transport failures leave the policy unknown.
export function unsupportedRead(error: unknown): undefined {
  if (error instanceof BaseError && error.walk(cause =>
    cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError)) return undefined;
  throw error;
}

export const factory = parseAbi([
  'function spawn(address parent,bytes32 parentTopic,address token,(address source,bool specialize,address defaultDelegate) approval,(address source,bool specialize,address defaultDelegate) veto,uint256 stake,uint8 quorum,uint256[3] periods,bytes32 manifestHash) returns (address democracy)',
  'function spawnWithPolicy(address parent,bytes32 parentTopic,address token,(address source,bool specialize,address defaultDelegate) approval,(address source,bool specialize,address defaultDelegate) veto,uint256 stake,uint8 quorum,uint256[3] periods,bytes32 manifestHash,(address bondAsset,address proposalFactory) policy) returns (address democracy)',
  'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)'
]);

export const governance = parseAbi([
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
  'function token() view returns (address)',
  'function bondAsset() view returns (address)',
  'function setBondAsset(address)',
  'function isTopicAllowed(bytes32,address,bytes) view returns (bool)',
  'function newProposalWithManifest(bytes32 topic,address destination,bytes data,uint256 blockStart,bytes32 manifestHash)',
  'function newProposalWithBond(bytes32 topic,address destination,bytes data,uint256 blockStart,bytes32 manifestHash,address expectedBondAsset)',
  'function addTopicWithManifest(bytes32 topic,address factory,bytes32 parent,uint256 stake,uint8 quorum,uint256[3] periods,address[] dests,bytes4[] sigs,bytes32 manifestHash)',
  'function changeTopicAllowance(bytes32 topic,address[] dests,bytes4[] sigs,bool[] allowed)',
  'function executeProposal(address approval) returns (bool,bytes)',
  'function unfinishedCancellationBlock(address approval) view returns (uint256)',
  'function cancelUnfinishedProposal(address approval)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)'
]);

export const delegation = parseAbi([
  'function delegatedTo(address) view returns (address)',
  'function delegatedToAt(address,uint256) view returns (address)',
  'function delegate(address)',
  'function createDelegation(address,address,address) returns (address)',
  'event InstanceCreated(address instance)'
]);

export const tokenAbi = parseAbi([
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)', 'function decimals() view returns (uint8)',
  'function symbol() view returns (string)', 'function totalSupplyAt(uint256) view returns (uint256)',
  'function balanceOfAt(address,uint256) view returns (uint256)'
]);

export const voteLabels = ['', 'Reject', 'Approve', 'Conflict', 'Blank'] as const;
export const track = parseAbi([
  'function voteDirect(uint8)', 'function voteSigned(bytes32)',
  'function getVoteHash(uint8) view returns (bytes32)',
  'function tabulateDirect(address)', 'function tabulateDelegated(address,bool)',
  'function tabulateSigned(uint8,uint256,bytes32[],bytes)',
  'function signatures(uint256) view returns (bytes32)', 'function finalize()',
  'function blockStart() view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
  'function signedRevealBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)', 'function result() view returns (uint8)',
  'function delegateOf(address) view returns (address)', 'function voteMap(address) view returns (uint8)',
  'function token() view returns (address)', 'function delegation() view returns (address)',
  'function quorum() view returns (uint8)', 'function results(uint8) view returns (uint256)',
  'event VoteSignatures(uint256 position,bytes32 merkleTree)'
]);

// Older packed inboxes can accept a record they will silently skip during replay.
export async function supportsBlank(client: PublicClient, chainId: number, address: Address, blockNumber: bigint) {
  const digest = await client.readContract({ address, abi: track, functionName: 'getVoteHash', args: [Blank], blockNumber }).catch(unsupportedRead);
  return digest === hashTypedData(ballot(chainId, address, Blank));
}
