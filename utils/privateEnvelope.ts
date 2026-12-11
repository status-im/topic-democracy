import { concatHex, encodeAbiParameters, getAddress, isAddress, keccak256, parseAbi, parseAbiParameters, sha256, type Address, type Hex } from 'viem';

export const privateInboxAbi = parseAbi([
  'function admissionImageId() view returns (bytes32)',
  'function submitEncrypted(bytes[] envelopes,bytes[] seals)',
  'function submitEncryptedBatch(bytes[] envelopes,bytes seal)',
  'function envelopeHashAt(uint256 index) view returns (bytes32)',
  'event SponsoredBallotAlreadyIncluded(uint256 indexed index,bytes32 indexed envelopeHash)',
  'event EncryptedBallot(uint256 indexed index,address indexed caller,bytes32 indexed envelopeHash,bytes envelope)'
]);

export function privateRelayId(chainId: number, track: Address, envelope: Hex) {
  return keccak256(encodeAbiParameters(parseAbiParameters('uint256,address,bytes32'), [BigInt(chainId), track, sha256(envelope)]));
}

export function privateBatchId(chainId: number, track: Address, envelopes: Hex[]) {
  const digest = sha256(concatHex(envelopes.map(envelope => sha256(envelope))));
  return keccak256(encodeAbiParameters(parseAbiParameters('uint256,address,uint256,bytes32'), [BigInt(chainId), track, BigInt(envelopes.length), digest]));
}

export function readPrivateBatch(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected a proven encrypted batch.');
  const f = value as Record<string, unknown>;
  if (Object.keys(f).some(k => !['version','chainId','track','envelopes','seal'].includes(k)) ||
      f.version !== 1 || typeof f.chainId !== 'number' || !Number.isSafeInteger(f.chainId) || f.chainId <= 0 ||
      typeof f.track !== 'string' || !isAddress(f.track) || !Array.isArray(f.envelopes) ||
      !f.envelopes.length || f.envelopes.length > 32 || f.envelopes.some(e => typeof e !== 'string' || !/^0x[\da-f]{332}$/i.test(e)) ||
      typeof f.seal !== 'string' || !/^0x[\da-f]{520}$/i.test(f.seal)) throw Error('Invalid encrypted batch format.');
  return { version: 1 as const, chainId: f.chainId, track: getAddress(f.track), envelopes: f.envelopes.map(e => e.toLowerCase() as Hex), seal: f.seal.toLowerCase() as Hex };
}

export function readPrivateEnvelope(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an encrypted ballot.');
  const file = value as Record<string, unknown>;
  const allowed = ['version', 'chainId', 'proposal', 'envelope', 'seal'];
  if (Object.keys(file).some(k => !allowed.includes(k)) || file.version !== 1 ||
      typeof file.chainId !== 'number' || !Number.isSafeInteger(file.chainId) || file.chainId <= 0 ||
      typeof file.proposal !== 'string' || !isAddress(file.proposal) ||
      typeof file.envelope !== 'string' || !/^0x[\da-f]{332}$/i.test(file.envelope) ||
      typeof file.seal !== 'string' || !/^0x[\da-f]{520}$/i.test(file.seal)) throw Error('Invalid private ballot format.');
  return { version: 1 as const, chainId: file.chainId, proposal: getAddress(file.proposal),
    envelope: file.envelope.toLowerCase() as Hex, seal: file.seal.toLowerCase() as Hex };
}
