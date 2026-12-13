import { getAddress, isAddress,
  parseAbi, sha256, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { privateInboxAbi, readPrivateEnvelope } from '../../utils/privateEnvelope.ts';
import { unsupportedRead } from './contracts.ts';

export const privateAbi = [...privateInboxAbi, ...parseAbi([
  'function imageId() view returns(bytes32)',
  'function coordinator() view returns(address)', 'function verifier() view returns(address)', 'function dataHash() view returns(bytes32)',
  'function encryptionKey() view returns(bytes32)', 'function configDigest() view returns(bytes32)', 'function setEncryptionKey(bytes32)',
  'function inboxCount() view returns(uint256)', 'function eligibleWeight() view returns(uint256)', 'function unrepresented() view returns(uint256)',
  'function sponsoredPosition(bytes32) view returns(uint256)',
  'function enrolledCount() view returns(uint256)', 'function tallyProven() view returns(bool)', 'function snapshotHash() view returns(bytes32)',
  'function voteEncrypted(bytes,bytes)'
])] as const;

export function privateCommand(chainId: number, track: Address, config: Hex, choice: 1 | 2, salt: Hex) {
  return { domain: { name: 'Topic Democracy', version: '1', chainId, verifyingContract: track }, primaryType: 'PrivateBallot',
    types: { PrivateBallot: [{ name: 'config', type: 'bytes32' }, { name: 'choice', type: 'uint8' }, { name: 'salt', type: 'bytes32' }] },
    message: { config, choice, salt } } as const;
}

export async function readPrivateImage(client: PublicClient, address: Address, blockNumber: bigint) {
  return client.readContract({ address, abi: privateAbi, functionName: 'admissionImageId', blockNumber }).catch(unsupportedRead);
}

export async function readPrivateTrack(client: PublicClient, address: Address, blockNumber: bigint) {
  const call = { address, abi: privateAbi, blockNumber };
  const [key, config, coordinator, action, image, proven, snapshotHash, count, enrolled, eligible, unrepresented] = await Promise.all([
    client.readContract({ ...call, functionName: 'encryptionKey' }), client.readContract({ ...call, functionName: 'configDigest' }),
    client.readContract({ ...call, functionName: 'coordinator' }), client.readContract({ ...call, functionName: 'dataHash' }),
    client.readContract({ ...call, functionName: 'imageId' }), client.readContract({ ...call, functionName: 'tallyProven' }),
    client.readContract({ ...call, functionName: 'snapshotHash' }), client.readContract({ ...call, functionName: 'inboxCount' }),
    client.readContract({ ...call, functionName: 'enrolledCount' }), client.readContract({ ...call, functionName: 'eligibleWeight' }),
    client.readContract({ ...call, functionName: 'unrepresented' })
  ]);
  return { key, config, coordinator, action, image, proven, snapshotHash, count, enrolled, eligible, unrepresented };
}

export type PrivateEnvelope = { version: 1; chainId: number; track: Address; kind: 0 | 1; caller: Address; envelope: Hex; seal: Hex };
// Only these public fields may enter portable files, browser state, and the separate sponsor endpoint.
export function readProvenEnvelope(value: unknown, chainId: number, track: Address): PrivateEnvelope {
  if (value === null || typeof value !== 'object') throw Error('Choose a proven encrypted ballot.');
  const v = value as Record<string, unknown>;
  const isProverOutput = 'track' in v;
  if (isProverOutput && (Object.keys(v).some(k => !['version', 'chainId', 'track', 'kind', 'caller', 'envelope', 'seal'].includes(k)) ||
      (v.kind !== 0 && v.kind !== 1) || typeof v.caller !== 'string' || !isAddress(v.caller) ||
      ((v.kind === 0) !== (getAddress(v.caller) === zeroAddress)))) throw Error('Invalid private command metadata.');
  const canonical = readPrivateEnvelope(isProverOutput ?
    { version: v.version, chainId: v.chainId, proposal: v.track, envelope: v.envelope, seal: v.seal } : v);
  if (canonical.chainId !== chainId || canonical.proposal !== getAddress(track)) throw Error('Encrypted ballot belongs to another chain or track.');
  return { version: 1, chainId, track, kind: isProverOutput && v.kind === 1 ? 1 : 0,
    caller: isProverOutput ? getAddress(v.caller as string) : zeroAddress, envelope: canonical.envelope, seal: canonical.seal };
}

export function walletPairing(value: string) {
  const url = new URL(value.trim());
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/admission' ||
      url.username || url.password || url.search || !/^#[0-9a-f]{64}$/.test(url.hash)) {
    throw Error('Paste the one-use connection printed by the local wallet prover.');
  }
  const bearer = url.hash.slice(1);
  url.hash = '';
  return { url: url.href, bearer };
}

export async function findPrivateReceipt(client: PublicClient, track: Address, envelopeHash: Hex, start: bigint, end: bigint, position?: bigint) {
  const id = envelopeHash.toLowerCase() as Hex;
  const head = await client.getBlock({ blockTag: 'latest' });
  const call = { address: track, abi: privateAbi, blockNumber: head.number };
  const count = await client.readContract({ ...call, functionName: 'inboxCount' });
  let match: bigint | undefined;
  if (position === undefined && count > 0n) {
    const sponsored = await client.readContract({ ...call, functionName: 'sponsoredPosition', args: [id] }).catch(unsupportedRead);
    if (sponsored) {
      if (sponsored > count || await client.readContract({ ...call, functionName: 'envelopeHashAt', args: [sponsored - 1n] }) !== id) {
        throw Error('The RPC returned an inconsistent sponsored inbox position.');
      }
      match = sponsored - 1n;
    }
  }
  if (position !== undefined && position < count) {
    if (await client.readContract({ ...call, functionName: 'envelopeHashAt', args: [position] }) === id) match = position;
  } else if (position === undefined && match === undefined && count > 0n) {
    const last = end < head.number ? end : head.number;
    let first = start, span = 2000n;
    while (first <= last && match === undefined) {
      const toBlock = first + span - 1n < last ? first + span - 1n : last;
      let logs;
      try { logs = await client.getContractEvents({ ...call, eventName: 'EncryptedBallot', args: { envelopeHash: id }, fromBlock: first, toBlock, strict: true }); }
      catch (err) { if (first === toBlock) throw err; span = (toBlock - first + 1n) / 2n; continue; }
      for (const log of logs) {
        if (log.removed || log.address.toLowerCase() !== track.toLowerCase() || log.args.index >= count ||
            sha256(log.args.envelope) !== id || log.args.envelopeHash !== id ||
            await client.readContract({ ...call, functionName: 'envelopeHashAt', args: [log.args.index] }) !== id) {
          throw Error('The RPC returned an inconsistent ciphertext record.');
        }
        match = log.args.index;
        break;
      }
      first = toBlock + 1n;
    }
  }
  if ((await client.getBlock({ blockNumber: head.number })).hash !== head.hash) throw Error('The chain reorganized during the inclusion check. Retry.');
  return { match, asOf: head.number };
}
