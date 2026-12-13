import { readFile, writeFile } from 'node:fs/promises';
import {
  createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseAbiParameters, sha256,
  zeroAddress, zeroHash, type Address, type Hex, type PublicClient
} from 'viem';
import { closingElectorate, logRanges, rules } from './export-election.ts';
import { key } from '../utils/referenceTally.ts';
import { privateInboxAbi } from '../utils/privateEnvelope.ts';

const policy = [...rules, ...privateInboxAbi, ...parseAbi([
  'function imageId() view returns (bytes32)', 'function encryptionKey() view returns (bytes32)',
  'event HolderEnrolled(address indexed holder)'
])] as const;

/** Export only public inputs. Read every reachable edge so RPC requests do not disclose which representatives voted. */
export async function exportPrivateElection(client: PublicClient, track: Address, candidates?: Address[]) {
  const close = await client.readContract({ address: track, abi: policy, functionName: 'voteBlockEnd' });
  if ((await client.getBlockNumber({ cacheTime: 0 })) <= close || !Number.isSafeInteger(Number(close))) throw Error('Expected a closed election at a supported height.');
  const closeHash = (await client.getBlock({ blockNumber: close })).hash;
  const query = { address: track, abi: policy, blockNumber: close };
  const [chainId, start, token, delegation, action, quorum, enrolled, encryptionKey, admissionImageId, tallyImageId, digest, count] = await Promise.all([
    client.getChainId(), client.readContract({ ...query, functionName: 'blockStart' }), client.readContract({ ...query, functionName: 'token' }),
    client.readContract({ ...query, functionName: 'delegation' }), client.readContract({ ...query, functionName: 'dataHash' }),
    client.readContract({ ...query, functionName: 'quorum' }), client.readContract({ ...query, functionName: 'enrollmentRequired' }),
    client.readContract({ ...query, functionName: 'encryptionKey' }), client.readContract({ ...query, functionName: 'admissionImageId' }),
    client.readContract({ ...query, functionName: 'imageId' }), client.readContract({ ...query, functionName: 'inboxDigest' }),
    client.readContract({ ...query, functionName: 'inboxCount' })
  ]);
  if (encryptionKey === zeroHash) throw Error('No coordinator key was set before closing.');
  const inbox: {kind: number; caller: Address; envelope: Hex}[] = [];
  const members = new Set<Address>();
  let reconstructed: Hex = zeroHash;
  const events = parseAbi(['event HolderEnrolled(address indexed holder)',
    'event EncryptedBallot(uint256 indexed index,address indexed caller,bytes32 indexed envelopeHash,bytes envelope)']);
  for await (const log of logRanges(start, close, async (fromBlock, toBlock) =>
    (await client.getLogs({ address: track, events, fromBlock, toBlock, strict: true }))
      .sort((a, b) => a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1))) {
    if (log.eventName === 'HolderEnrolled') { members.add(key(log.args.holder)); continue; }
    const { index, caller, envelope, envelopeHash } = log.args;
    if (index !== BigInt(inbox.length) || envelope.length !== 334 || sha256(envelope) !== envelopeHash) throw Error('Incomplete or inconsistent encrypted inbox.');
    const kind = caller === zeroAddress ? 0 : 1;
    reconstructed = keccak256(encodeAbiParameters(parseAbiParameters('bytes32,uint256,address,bytes32'), [reconstructed, BigInt(kind), caller, envelopeHash]));
    inbox.push({ kind, caller, envelope });
  }
  if (reconstructed !== digest || BigInt(inbox.length) !== count) throw Error('Ciphertext transcript does not match the sealed election.');
  const { holders, edges } = await closingElectorate(client, { track, token, delegation, close, enrolled, quorum }, members, candidates);
  if ((await client.getBlock({ blockNumber: close })).hash !== closeHash) throw Error('Closing block reorganized during export. Retry.');
  return { chainId, track, action, token, delegation, close: Number(close), quorum, holders, nodes: [...edges.keys()].sort(),
    admissionImageId, tallyImageId, encryptionKey, inbox };
}

if (import.meta.main) {
  const [rpc, track, output, census] = process.argv.slice(2);
  if (!rpc || !track || !output) throw Error('Usage: node scripts/export-private-election.ts RPC TRACK election.json [holder-candidates.json]');
  const candidates: unknown = census ? JSON.parse(await readFile(census, 'utf8')) : undefined;
  if (candidates !== undefined && !Array.isArray(candidates)) throw Error('Expected a JSON array of holder addresses.');
  const election = await exportPrivateElection(createPublicClient({ transport: http(rpc), cacheTime: 0 }), getAddress(track), candidates?.map(a => getAddress(a)));
  await writeFile(output, JSON.stringify(election) + '\n');
}
