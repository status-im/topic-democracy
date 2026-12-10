import { decodeAbiParameters, encodeAbiParameters, isHex, parseAbi, parseAbiParameters, size, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { cachedWeight, closedHead, type SubmitProof } from './proofSnapshot.ts';

export type ViewPolicy = { asset: Address; verifier: Address; imageId: Hex };
export const viewWeightAbi = parseAbi([
  'function verifier() view returns (address)', 'function imageId() view returns (bytes32)',
  'function balanceOfAt(address,uint256) view returns (uint256)', 'function totalSupplyAt(uint256) view returns (uint256)',
  'function blockHashes(uint256) view returns (bytes32)', 'function submitWeight(uint256,address,bool,uint256,bytes)', 'error MissingWeight()'
]);
const viewFactoryAbi = parseAbi([
  'function viewAdapterFor(address,address,bytes32) view returns (address)', 'function getOrCreateView(address,address,bytes32) returns (address)'
]);
const journalTypes = parseAbiParameters('uint256,address,address,uint256,bytes32,address,bool,uint256');

export async function prepareViewAdapter(client: PublicClient, transact: SubmitProof, factory: Address, policy: ViewPolicy) {
  const args = [policy.asset, policy.verifier, policy.imageId] as const;
  if (policy.verifier === zeroAddress || policy.imageId === zeroHash) throw Error('A deployed verifier and a nonzero reviewed program ID are required.');
  const read = () => client.readContract({ address: factory, abi: viewFactoryAbi, functionName: 'viewAdapterFor', args });
  const existing = await read();
  if (existing !== zeroAddress) return existing;
  await transact({ address: factory, abi: viewFactoryAbi, functionName: 'getOrCreateView', args });
  const adapter = await read();
  if (adapter === zeroAddress) throw Error('The view adapter is missing after deployment.');
  return adapter;
}

export function parseViewReceipt(input: string) {
  if (input.length > 64 * 1024) throw Error('View receipt exceeds 64 KiB.');
  const data = JSON.parse(input);
  if (!data || !isHex(data.journal, { strict: true }) || size(data.journal) !== 256 ||
      !isHex(data.imageId, { strict: true }) || size(data.imageId) !== 32 ||
      !isHex(data.seal, { strict: true }) || data.seal === '0x' || data.seal.length % 2) {
    throw Error('Import a proven ERC-20 view receipt containing its image ID, 256-byte journal and seal.');
  }
  const words = decodeAbiParameters(journalTypes, data.journal);
  if (encodeAbiParameters(journalTypes, words) !== data.journal.toLowerCase()) throw Error('Invalid ERC-20 view journal encoding.');
  const [chainId, adapter, asset, height, blockHash, holder, supply, value] = words;
  if (supply && holder !== zeroAddress) throw Error('A supply receipt must use the zero holder address.');
  return { chainId, adapter, asset, height, blockHash, holder, supply, value, imageId: data.imageId.toLowerCase() as Hex, seal: data.seal as Hex };
}
export type ViewReceipt = ReturnType<typeof parseViewReceipt>;

export async function submitViewReceipt(client: PublicClient, transact: SubmitProof, policy: ViewPolicy, adapter: Address, close: bigint, proof: ViewReceipt) {
  if (proof.chainId !== BigInt(await client.getChainId()) || proof.adapter.toLowerCase() !== adapter.toLowerCase() ||
      proof.asset.toLowerCase() !== policy.asset.toLowerCase() || proof.height !== close || proof.imageId !== policy.imageId.toLowerCase()) {
    throw Error('This receipt belongs to a different chain, adapter, asset, closing block or proof program.');
  }
  const head = await closedHead(client, close);
  const contract = { address: adapter, abi: viewWeightAbi };
  const pinned = await client.readContract({ ...contract, functionName: 'blockHashes', args: [close] });
  if (pinned === zeroHash && head >= close + 256n) throw Error('The 256-block window expired before this snapshot was pinned.');
  const canonical = pinned === zeroHash ? (await client.getBlock({ blockNumber: close })).hash : pinned;
  if (canonical !== proof.blockHash) throw Error('The proof journal refers to a different closing block hash.');
  const read = () => proof.supply
    ? client.readContract({ ...contract, functionName: 'totalSupplyAt', args: [close] })
    : client.readContract({ ...contract, functionName: 'balanceOfAt', args: [proof.holder, close] });
  const saved = await cachedWeight(read);
  if (saved === undefined) {
    await transact({ ...contract, functionName: 'submitWeight', args: [close, proof.holder, proof.supply, proof.value, proof.seal] });
  }
  if ((saved ?? await read()) !== proof.value) throw Error('The authenticated value differs from this receipt.');
  return `Verified ${proof.supply ? 'total supply' : 'balance of ' + proof.holder} at block ${close} (${proof.value} base units).`;
}
