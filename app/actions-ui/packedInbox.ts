import { concatHex, keccak256, parseAbi, toHex } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { Blank } from '../../utils/signedVote.ts';
import type { SignedBallot } from './ballotFiles.ts';
import { supportsBlank } from './contracts.ts';

export const packedAbi = parseAbi([
  'function enrollmentRequired() view returns (bool)', 'function enrolled(address) view returns (bool)',
  'function enroll(address[])', 'function enrollAndVote(uint8)', 'function submitBallots(bytes)', 'function countHolders(address[])',
  'function processBatchRange(uint256,bytes,uint256)', 'function batchHash(uint256) view returns (bytes32)',
  'function pinSnapshot()', 'function inboxCount() view returns (uint256)', 'function batchCount() view returns (uint256)',
  'function blockStart() view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
  'function processedRecords(uint256) view returns (uint256)', 'function counted(address) view returns (bool)',
  'function imageId() view returns (bytes32)', 'function snapshotHash() view returns (bytes32)',
  'function journalDigest(uint256[6]) view returns (bytes32)',
  'function submitTallyProof(bytes,uint256,uint256,uint256,uint256,uint256,uint256)',
  'event BallotBatch(uint256 indexed batch,bytes32 indexed bodyHash,bytes records)'
]);

export function packBallots(votes: readonly Pick<SignedBallot, 'choice' | 'signature'>[]) {
  return concatHex(votes.flatMap(vote => [toHex(vote.choice, { size: 1 }), vote.signature]));
}

type LocatedBatch = { batch: bigint; records: Hex; record: number; blockNumber: bigint };
const incomplete = 'The RPC returned incomplete or inconsistent inbox history. Retry with an RPC that serves this track’s logs.';

async function searchInbox(client: PublicClient, proposal: Address, position?: bigint, vote?: SignedBallot) {
  const anchor = await client.getBlock({ blockTag: 'latest' });
  // A legacy inbox can commit a mixed batch and skip its blank records during replay.
  if (vote?.choice === Blank && !await supportsBlank(client, client.chain?.id ?? await client.getChainId(), proposal, anchor.number)) {
    throw Error('This track does not accept blank votes.');
  }
  const needle = vote && packBallots([vote]).slice(2).toLowerCase();
  const query = { address: proposal, abi: packedAbi, blockNumber: anchor.number };
  const [start, end, count] = await Promise.all([
    client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'voteBlockEnd' }),
    client.readContract({ ...query, functionName: 'batchCount' })
  ]);
  async function finish(match?: LocatedBatch) {
    if ((await client.getBlock({ blockNumber: anchor.number })).hash !== anchor.hash) throw Error('The chain reorganized during the receipt lookup. Retry on the current chain.');
    return { asOf: anchor.number, match };
  }
  if (count === 0n || (position !== undefined && position >= count)) return finish();
  const readHash = (index: bigint) => client.readContract({ ...query, functionName: 'batchHash', args: [index] });
  const indexed = position === undefined ? undefined : await readHash(position);
  const last = end < anchor.number ? end : anchor.number;
  const seen = new Map<bigint, Hex>();
  let fromBlock = start, span = 2000n;
  while (fromBlock <= last) {
    const toBlock = fromBlock + span - 1n < last ? fromBlock + span - 1n : last;
    let logs;
    try {
      logs = await client.getContractEvents({ address: proposal, abi: packedAbi, eventName: 'BallotBatch',
        args: position === undefined ? undefined : { batch: position, bodyHash: indexed }, fromBlock, toBlock, strict: true });
    } catch (cause) {
      if (fromBlock === toBlock) throw Error(incomplete, { cause });
      span = (toBlock - fromBlock + 1n) / 2n;
      continue;
    }
    for (const log of logs) {
      const { batch, bodyHash, records } = log.args;
      if (log.removed || log.address.toLowerCase() !== proposal.toLowerCase() || log.blockNumber < fromBlock || log.blockNumber > toBlock ||
        batch >= count || (position !== undefined && batch !== position) || records.length <= 2 ||
        (records.length - 2) % 132 !== 0 || keccak256(records) !== bodyHash) throw Error(incomplete);
      const previous = seen.get(batch);
      if (previous !== undefined) {
        if (previous !== bodyHash) throw Error(incomplete);
        continue;
      }
      seen.set(batch, bodyHash);
      const body = records.toLowerCase();
      // Unaligned bytes can span two signed records and cannot establish inclusion.
      let record = -1;
      for (let offset = 2; offset < body.length; offset += 132) {
        if (!needle || body.slice(offset, offset + 132) === needle) { record = (offset - 2) / 132; break; }
      }
      if (record >= 0 || position !== undefined) {
        if ((indexed ?? await readHash(batch)) !== bodyHash) throw Error(incomplete);
        if (record < 0) return finish();
        // The same batch can be republished at a different height after a reorganization.
        const blockNumber = log.blockNumber;
        const inclusion = blockNumber === anchor.number ? anchor : await client.getBlock({ blockNumber });
        if (inclusion.hash !== log.blockHash) throw Error(incomplete);
        return finish({ batch, records, record, blockNumber });
      }
    }
    fromBlock = toBlock + 1n;
  }
  // A missing log or a stale body must never turn an unknown answer into confirmed absence.
  if (position !== undefined || BigInt(seen.size) !== count) throw Error(incomplete);
  for (let first = 0n; first < count; first += 16n) {
    const length = Number(count - first < 16n ? count - first : 16n);
    await Promise.all(Array.from({ length }, async (_, offset) => {
      const index = first + BigInt(offset);
      if (seen.get(index) !== await readHash(index)) throw Error(incomplete);
    }));
  }
  return finish();
}

export function findBallotReceipt(client: PublicClient, proposal: Address, vote: SignedBallot, position?: bigint) {
  return searchInbox(client, proposal, position, vote);
}

export async function publishedBatch(client: PublicClient, proposal: Address, position: bigint): Promise<Hex> {
  const { match, asOf } = await searchInbox(client, proposal, position);
  if (!match) throw Error(`No inbox batch at position ${position} through block ${asOf}.`);
  return match.records;
}
