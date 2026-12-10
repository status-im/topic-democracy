import { formatEther, keccak256, parseAbi, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { expandProofNodes } from '../../utils/storageProof.ts';
import { cachedWeight, closedHead, closingHeader, type SubmitProof } from './proofSnapshot.ts';
export { executionHeader } from './proofSnapshot.ts';

export const nativeWeightAbi = parseAbi([
  'function blockHashes(uint256) view returns (bytes32)', 'function stateRoots(uint256) view returns (bytes32)',
  'function balanceOfAt(address,uint256) view returns (uint256)',
  'function proveBlock(uint256,bytes)', 'function proveBalance(uint256,address,bytes[])',
  'error MissingWeight()', 'error BlockHashUnavailable()', 'error IncorrectHeader()', 'error MissingStateRoot()'
]);

export async function proveNativeBalance(client: PublicClient, transact: SubmitProof,
  adapter: Address, close: bigint, holder: Address): Promise<string> {
  const contract = { address: adapter, abi: nativeWeightAbi };
  const head = await closedHead(client, close);

  const readBalance = () => client.readContract({ ...contract, functionName: 'balanceOfAt', args: [holder, close] });
  const confirmed = (balance: bigint) => `ETH balance proven for ${holder} at block ${close} (${formatEther(balance)} ETH).`;
  const cached = await cachedWeight(readBalance);
  if (cached !== undefined) return confirmed(cached);

  let root = await client.readContract({ ...contract, functionName: 'stateRoots', args: [close] });
  let header: Hex | undefined;
  if (root === zeroHash) {
    const snapshot = await closingHeader(client, adapter, close, head);
    header = snapshot.header;
    root = snapshot.root;
  }
  const witness = await client.getProof({ address: holder, storageKeys: [], blockNumber: close })
    .catch((cause: unknown) => { throw new Error(`The RPC could not provide an ETH account proof for block ${close}. A node with historical proof data is required.`, { cause }); });
  const nodes = expandProofNodes(witness.accountProof, keccak256(holder));
  if (keccak256(nodes[0] ?? '0x80') !== root) throw new Error('The ETH account proof belongs to a different state root. Refresh the chain data and retry.');
  if (header !== undefined) await transact({ ...contract, functionName: 'proveBlock', args: [close, header] });
  await transact({ ...contract, functionName: 'proveBalance', args: [close, holder, nodes] });
  return confirmed(await readBalance());
}
