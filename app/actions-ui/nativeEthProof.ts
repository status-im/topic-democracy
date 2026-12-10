import { BaseError, ContractFunctionRevertedError, formatEther, keccak256, parseAbi, toHex, toRlp, zeroHash } from 'viem';
import type { Address, Hex, PublicClient, RpcBlock } from 'viem';
import { expandProofNodes } from '../../utils/storageProof.ts';
import type { useGovernance } from '../governance.tsx';

export const nativeWeightAbi = parseAbi([
  'function blockHashes(uint256) view returns (bytes32)', 'function stateRoots(uint256) view returns (bytes32)',
  'function balanceOfAt(address,uint256) view returns (uint256)',
  'function proveBlock(uint256,bytes)', 'function proveBalance(uint256,address,bytes[])',
  'error MissingWeight()', 'error BlockHashUnavailable()', 'error IncorrectHeader()', 'error MissingStateRoot()'
]);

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

export async function proveNativeBalance(client: PublicClient, transact: ReturnType<typeof useGovernance>['transact'],
  adapter: Address, close: bigint, holder: Address): Promise<string> {
  const contract = { address: adapter, abi: nativeWeightAbi };
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if (head <= close) throw new Error('Wait for the voting block to close before proving a balance.');

  const readBalance = () => client.readContract({ ...contract, functionName: 'balanceOfAt', args: [holder, close] });
  const confirmed = (balance: bigint) => `ETH balance proven for ${holder} at block ${close} (${formatEther(balance)} ETH).`;
  try {
    return confirmed(await readBalance());
  } catch (error) {
    const revert = error instanceof BaseError && error.walk(cause => cause instanceof ContractFunctionRevertedError);
    if (!(revert instanceof ContractFunctionRevertedError && revert.data?.errorName === 'MissingWeight')) throw error;
  }

  let root = await client.readContract({ ...contract, functionName: 'stateRoots', args: [close] });
  let header: Hex | undefined;
  if (root === zeroHash) {
    const pinned = await client.readContract({ ...contract, functionName: 'blockHashes', args: [close] });
    if (pinned === zeroHash && head >= close + 256n) throw new Error('The 256-block window expired before this snapshot was pinned.');
    const block = await client.request({ method: 'eth_getBlockByNumber', params: [toHex(close), false] });
    if (!block || BigInt(block.number ?? -1) !== close || (pinned !== zeroHash && pinned !== block.hash)) {
      throw new Error('The RPC could not retrieve the matching closing block.');
    }
    header = executionHeader(block);
    root = block.stateRoot;
  }
  const witness = await client.getProof({ address: holder, storageKeys: [], blockNumber: close })
    .catch((cause: unknown) => { throw new Error(`The RPC could not provide an ETH account proof for block ${close}. A node with historical proof data is required.`, { cause }); });
  const nodes = expandProofNodes(witness.accountProof, keccak256(holder));
  if (keccak256(nodes[0] ?? '0x80') !== root) throw new Error('The ETH account proof belongs to a different state root. Refresh the chain data and retry.');
  if (header !== undefined) await transact({ ...contract, functionName: 'proveBlock', args: [close, header] });
  await transact({ ...contract, functionName: 'proveBalance', args: [close, holder, nodes] });
  return confirmed(await readBalance());
}
