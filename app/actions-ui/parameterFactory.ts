import { encodeFunctionData, keccak256, parseAbi, zeroAddress, type Address, type PublicClient } from 'viem';
import { MAX_PARAMETER_CHOICES } from '../../storage/manifest.ts';
import type { TopicItem } from '../model.ts';
import { governance, unsupportedRead } from './contracts.ts';

const factory = parseAbi([
  'function base() view returns (address)',
  'function predictInstanceAddress(address,bytes,uint256) view returns (address)',
  'function newInstance(address,bytes,uint256) returns (address)'
]);
const initializer = parseAbi(['function initialize(address,address,bytes32,uint256,uint256,uint256,uint8,address)']);

// A topic can use a custom factory that creates fixed proposals only. Try both
// deterministic deployment methods at the same block using read-only RPC calls.
export async function supportsParameterProposals(client: PublicClient, democracy: Address, topic: TopicItem) {
  const limit = await client.readContract({ address: democracy, abi: governance, functionName: 'MAX_PARAMETER_CHOICES' })
    .catch(unsupportedRead);
  if (!limit || limit < BigInt(MAX_PARAMETER_CHOICES)) return false;
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const query = { address: topic.proposalFactory, abi: factory, blockNumber, account: democracy };
  const [base, token] = await Promise.all([
    client.readContract({ ...query, functionName: 'base' }),
    client.readContract({ address: democracy, abi: governance, functionName: 'token', blockNumber })
  ]);
  const init = encodeFunctionData({ abi: initializer, functionName: 'initialize', args: [
    token, topic.approveDelegation, topic.id, topic.tabulationDelay, blockNumber + topic.startDelay + 1n,
    topic.votingDelay, topic.quorum, democracy
  ] });
  const args = [base, init, BigInt(keccak256(init))] as const;
  const predicted = await client.readContract({ ...query, functionName: 'predictInstanceAddress', args }).catch(unsupportedRead);
  if (!predicted || predicted === zeroAddress) return false;
  const simulated = await client.simulateContract({ ...query, functionName: 'newInstance', args }).catch(unsupportedRead);
  return predicted === simulated?.result;
}
