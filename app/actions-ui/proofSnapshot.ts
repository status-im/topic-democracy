import { BaseError, ContractFunctionRevertedError, keccak256, parseAbi, toHex, toRlp, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient, RpcBlock } from 'viem';
import type { useGovernance } from '../governance.tsx';
import type { TopicItem } from '../model.ts';
import { governance, tokenAbi, topicCreated, topicInfo, unsupportedRead } from './contracts.ts';
import { packedTallyRetryBlocks, type DisputePolicy } from './optimistic.ts';
import { factoryAbi, readFactory } from './spawnFactory.ts';

export type SubmitProof = ReturnType<typeof useGovernance>['transact'];

export function weightErrorName(error: unknown) {
  const revert = error instanceof BaseError && error.walk(cause => cause instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
}

export async function cachedWeight(read: () => Promise<bigint>) {
  try { return await read(); }
  catch (error) { if (weightErrorName(error) !== 'MissingWeight') throw error; }
}

export async function closedHead(client: PublicClient, close: bigint) {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if (head <= close) throw new Error('Wait for the voting block to close before proving a balance.');
  return head;
}

const anchorAbi = parseAbi(['function blockHashes(uint256) view returns (bytes32)', 'function pinBlock(uint256) returns (bytes32)']);
const storageRoot = parseAbi(['function storageRoots(uint256) view returns (bytes32)']);

// A whole-electorate tally checks coverage against supply even for simple majority.
export function requiresSupply(quorum: number, enrolled?: boolean) {
  return quorum !== 2 || enrolled === false;
}

// Preview one consistent snapshot. The contracts check again with each track's actual closing balances.
export async function checkVotingSupply(client: PublicClient, source: Address, accounts: readonly Address[], blockNumber: bigint) {
  const query = { address: source, abi: tokenAbi, blockNumber };
  const [supply, ...balances] = await Promise.all([
    client.readContract({ ...query, functionName: 'totalSupplyAt', args: [blockNumber] }),
    ...accounts.map(owner => client.readContract({ ...query, functionName: 'balanceOfAt', args: [owner, blockNumber] }))
  ]);
  if (balances.reduce((sum, balance) => sum + balance, 0n) > supply) {
    throw Error('Excluded balances exceed the reported supply. Check the accounts and voting source before using this tally policy.');
  }
}

const proofTransactions = (exceptionCount: number, storageProof = true) =>
  (storageProof ? 2n : 1n) + BigInt(exceptionCount);

async function assertionProofBlocks(client: PublicClient, source: Address, blockNumber: bigint, exceptionCount: number) {
  const query = { address: source, args: [0n], blockNumber } as const;
  const anchor = await client.readContract({ ...query, abi: anchorAbi, functionName: 'blockHashes' }).catch(unsupportedRead);
  if (anchor === undefined) return 0n;
  // A view receipt is one transaction. Storage proofs authenticate the token, then its supply.
  // Both adapters also need one closing balance proof for each excluded holder.
  const root = await client.readContract({ ...query, abi: storageRoot, functionName: 'storageRoots' }).catch(unsupportedRead);
  return proofTransactions(exceptionCount, root !== undefined);
}

// Reserve one confirmation after close, any prerequisite transactions, and the post.
const confirmationAndPost = 2n;
const collateralApproval = 1n;
const longestPostingDelay = (exceptionCount: number) => confirmationAndPost + collateralApproval + proofTransactions(exceptionCount);

function minimumTabulation(dispute: DisputePolicy, proofBlocks: bigint) {
  const spare = packedTallyRetryBlocks - dispute.reviewBlocks - dispute.responseBlocks;
  const approval = dispute.collateral === zeroAddress ? 0n : collateralApproval;
  return confirmationAndPost + approval + proofBlocks - spare;
}

export async function checkAssertionWindow(client: PublicClient, source: Address, whole: boolean,
  dispute: DisputePolicy, delay: string, blockNumber: bigint, exceptionCount = 0) {
  const tabulation = BigInt(delay) || 1n;
  const proofBlocks = whole && tabulation < minimumTabulation(dispute, proofTransactions(exceptionCount))
    ? await assertionProofBlocks(client, source, blockNumber, exceptionCount) : 0n;
  const required = minimumTabulation(dispute, proofBlocks);
  if (tabulation < required) {
    throw Error(`Set the tabulation period to at least ${required} blocks for an optimistic tally or shorten the dispute windows. Allow extra time for publishing evidence and transaction delays.`);
  }
}

export function exceptionTopics(topics: TopicItem[]) {
  return topics.map(t => [t.id, t.proposalFactory, t.quorum, t.tabulationDelay].join('/')).sort().join(',');
}

type ExceptionPolicy = { topics: string; source: Address; models: { address: Address; base: Address }[] };

// The directory may trail the RPC head. Topic terms are immutable, but a factory can be replaced.
export async function topicsCurrent(client: PublicClient, address: Address, topics: TopicItem[], indexed: bigint, blockNumber: bigint) {
  if (indexed === blockNumber) return true;
  if (indexed > blockNumber) return false;
  const created = await client.getLogs({ address, event: topicCreated, fromBlock: indexed + 1n, toBlock: blockNumber });
  if (created.length) return false;
  const assignments = await Promise.all(topics.map(({ id }) =>
    client.readContract({ address, abi: [topicInfo], functionName: 'topicInfo', args: [id], blockNumber })));
  return assignments.every((info, i) => info.proposalFactory === topics[i].proposalFactory);
}

export async function unchangedPolicy(client: PublicClient, democracy: Address, policy: ExceptionPolicy, blockNumber: bigint) {
  const [token, ...bases] = await Promise.all([
    client.readContract({ address: democracy, abi: governance, functionName: 'token', blockNumber }),
    ...policy.models.map(({ address }) => client.readContract({ address, abi: factoryAbi, functionName: 'base', blockNumber }))
  ]);
  return token === policy.source && policy.models.every(({ base }, i) => base === bases[i]);
}

export async function reviewExceptions(client: PublicClient, democracy: Address, topics: TopicItem[],
  accounts: readonly Address[], blockNumber: bigint) {
  if (!accounts.length || !topics.length) return { warnings: [] };
  const candidates = topics.filter(topic => topic.tabulationDelay < longestPostingDelay(accounts.length));
  const supplyQuorum = topics.some(topic => requiresSupply(topic.quorum));
  // The democracy revalidates every active factory when applying a nonempty policy.
  const factories = new Set(topics.map(topic => topic.proposalFactory));
  const ballots = await Promise.all(Array.from(factories, factory => readFactory(client, factory, blockNumber)));
  const whole = ballots.filter(ballot => ballot.packed?.enrolled === false);
  const source = await client.readContract({ address: democracy, abi: governance, functionName: 'token', blockNumber });
  const policy: ExceptionPolicy = { topics: exceptionTopics(topics), source, models: ballots };
  if (!supplyQuorum && !whole.length) return { policy, warnings: [] };
  await checkVotingSupply(client, source, accounts, blockNumber);
  if (!candidates.length || !whole.some(ballot => ballot.dispute)) return { policy, warnings: [] };
  const proofBlocks = await assertionProofBlocks(client, source, blockNumber, accounts.length);
  if (!proofBlocks) return { policy, warnings: [] };
  const minimums = new Map<Address, bigint>();
  for (const { address, dispute } of whole) {
    if (dispute) minimums.set(address, minimumTabulation(dispute, proofBlocks));
  }
  const warnings = candidates.flatMap(topic => {
    const required = minimums.get(topic.proposalFactory);
    const delay = topic.tabulationDelay || 1n;
    return required !== undefined && delay < required ? [{ id: topic.id, title: topic.title, delay, required }] : [];
  });
  return { policy, warnings };
}

// After observing close + 1, a fresh claim needs a header, a balance proof and a tabulation.
// Packed tracks can finish counting past their nominal tabulation deadline.
export async function checkClaimWindow(client: PublicClient, source: Address, factory: Address | Awaited<ReturnType<typeof readFactory>>,
  delay: string, blockNumber: bigint, exceptionCount = 0) {
  // Include exception proofs even when both dispute windows use the full retry period.
  if (BigInt(delay) >= longestPostingDelay(exceptionCount)) return;
  const ballot = typeof factory === 'string' ? await readFactory(client, factory, blockNumber) : factory;
  if (ballot.packed && ballot.dispute) {
    return checkAssertionWindow(client, source, !ballot.packed.enrolled, ballot.dispute, delay, blockNumber, exceptionCount);
  }
  if (ballot.packed || BigInt(delay) >= 4n) return;
  const anchor = await client.readContract({ address: source, abi: anchorAbi, functionName: 'blockHashes', args: [0n], blockNumber }).catch(unsupportedRead);
  if (anchor === undefined) return;
  throw Error('Set the tabulation period to at least 4 blocks for balance proofs and vote counting on each track. Allow more time for additional voters and confirmation delays.');
}

export async function pinWeightBlock(client: PublicClient, transact: SubmitProof, adapter: Address, close: bigint) {
  const contract = { address: adapter, abi: anchorAbi };
  const pinned = await client.readContract({ ...contract, functionName: 'blockHashes', args: [close] });
  if (pinned === zeroHash) {
    const head = await closedHead(client, close);
    if (head >= close + 256n) throw Error('The 256-block window expired before this snapshot was pinned.');
    await transact({ ...contract, functionName: 'pinBlock', args: [close] });
  }
  return `Balance snapshot pinned for block ${close}. Historical balance proofs can use this anchor.`;
}

export async function closingHeader(client: PublicClient, adapter: Address, close: bigint, head: bigint) {
  const pinned = await client.readContract({ address: adapter, abi: anchorAbi, functionName: 'blockHashes', args: [close] });
  if (pinned === zeroHash && head >= close + 256n) throw new Error('The 256-block window expired before this snapshot was pinned.');
  const block = await client.request({ method: 'eth_getBlockByNumber', params: [toHex(close), false] });
  if (!block || BigInt(block.number ?? -1) !== close || (pinned !== zeroHash && pinned !== block.hash)) {
    throw new Error('The RPC could not retrieve the matching closing block.');
  }
  return { header: executionHeader(block), root: block.stateRoot };
}

// RLP integers have no leading zero bytes. The integer zero has an empty payload.
function integer(quantity: Hex): Hex {
  const value = BigInt(quantity);
  return value === 0n ? '0x' : toHex(value);
}

export function executionHeader(block: RpcBlock): Hex {
  if (block.number === null || block.logsBloom === null || block.nonce === null || block.hash === null) {
    throw new Error('The RPC returned a pending or incomplete execution header.');
  }
  const fields = [
    block.parentHash, block.sha3Uncles, block.miner, block.stateRoot, block.transactionsRoot, block.receiptsRoot,
    block.logsBloom, integer(block.difficulty), integer(block.number), integer(block.gasLimit), integer(block.gasUsed),
    integer(block.timestamp), block.extraData, block.mixHash, block.nonce
  ];
  // Optional fields occur in consensus order as successive Ethereum hard forks activate them.
  if (block.baseFeePerGas != null) fields.push(integer(block.baseFeePerGas));
  if (block.withdrawalsRoot != null) fields.push(block.withdrawalsRoot);
  if (block.blobGasUsed != null) fields.push(integer(block.blobGasUsed));
  if (block.excessBlobGas != null) fields.push(integer(block.excessBlobGas));
  if (block.parentBeaconBlockRoot != null) fields.push(block.parentBeaconBlockRoot);
  if (block.requestsHash != null) fields.push(block.requestsHash);
  if (block.blockAccessListHash != null) fields.push(block.blockAccessListHash);
  if (block.slotNumber != null) fields.push(integer(block.slotNumber));
  const header = toRlp(fields);
  if (keccak256(header) !== block.hash.toLowerCase()) {
    throw new Error('The execution header fields from the RPC do not match the closing block hash.');
  }
  return header;
}
