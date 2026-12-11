import { encodeAbiParameters, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { expandProofNodes } from '../../utils/storageProof.ts';
import { cachedWeight, closedHead, closingHeader, type SubmitProof } from './proofSnapshot.ts';
import { unsupportedRead } from './contracts.ts';
import { viewWeightAbi, type ViewPolicy } from './viewWeight.ts';

export const storageWeightAbi = parseAbi([
  'function asset() view returns (address)', 'function balancesSlot() view returns (uint256)',
  'function totalSupplySlot() view returns (uint256)', 'function supplyFromAccountBalance() view returns (bool)', 'function tokenCodeHash() view returns (bytes32)',
  'function storageRoots(uint256) view returns (bytes32)', 'function balanceOfAt(address,uint256) view returns (uint256)',
  'function totalSupplyAt(uint256) view returns (uint256)', 'function proveToken(uint256,bytes,bytes[])',
  'function proveBalance(uint256,address,bytes[])', 'function proveSupply(uint256,bytes[])', 'error MissingWeight()'
]);
const factoryAbi = parseAbi([
  'function adapterFor(address,uint256,uint256) view returns (address)',
  'function getOrCreate(address,uint256,uint256) returns (address)',
  'function weth9AdapterFor(address,bytes32) view returns (address)', 'function getOrCreateWETH9(address,bytes32) returns (address)'
]);
const assetAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);

type StoredSupplyLayout = { asset: Address; balancesSlot: bigint; totalSupplySlot: bigint };
export type ERC20Layout = StoredSupplyLayout | { asset: Address; balancesSlot: bigint; totalSupplySlot: undefined };
// Runtime of mainnet WETH9 at 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2, including compiler metadata.
export const mainnetWETH9CodeHash = '0xd0a06b12ac47863b5c7be4185c2deaad1c61557033f56c7d4ea74429cbb25e23';

function balanceKey(holder: Address, slot: bigint) {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [holder, slot]));
}

export async function prepareERC20Adapter(client: PublicClient, transact: SubmitProof, factory: Address,
  { asset, balancesSlot, totalSupplySlot }: StoredSupplyLayout, sampleHolder: Address): Promise<Address> {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const query = { address: asset, abi: assetAbi, blockNumber };
  const [balance, supply, balanceWord, supplyWord] = await Promise.all([
    client.readContract({ ...query, functionName: 'balanceOf', args: [sampleHolder] }),
    client.readContract({ ...query, functionName: 'totalSupply' }),
    client.getStorageAt({ address: asset, blockNumber, slot: balanceKey(sampleHolder, balancesSlot) }),
    client.getStorageAt({ address: asset, blockNumber, slot: toHex(totalSupplySlot, { size: 32 }) })
  ]);
  if (balance === 0n) throw Error('Choose a sample holder with a positive token balance to verify the balances mapping slot.');
  if (balance !== BigInt(balanceWord ?? 0) || supply !== BigInt(supplyWord ?? 0)) {
    throw Error('The supplied storage layout disagrees with the token’s balanceOf or totalSupply at the same block.');
  }
  const args = [asset, balancesSlot, totalSupplySlot] as const;
  const read = () => client.readContract({ address: factory, abi: factoryAbi, functionName: 'adapterFor', args });
  const existing = await read();
  if (existing !== zeroAddress) return existing;
  await transact({ address: factory, abi: factoryAbi, functionName: 'getOrCreate', args });
  const adapter = await read();
  if (adapter === zeroAddress) throw Error('The adapter is missing after deployment.');
  return adapter;
}

export async function prepareWETH9Adapter(client: PublicClient, transact: SubmitProof, factory: Address, asset: Address, reviewedHash: Hex): Promise<Address> {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const code = await client.getCode({ address: asset, blockNumber });
  if (!code || keccak256(code) !== reviewedHash.toLowerCase()) throw Error('The WETH9 runtime at this address differs from the reviewed code hash.');
  const args = [asset, reviewedHash] as const;
  const read = () => client.readContract({ address: factory, abi: factoryAbi, functionName: 'weth9AdapterFor', args });
  const existing = await read();
  if (existing !== zeroAddress) return existing;
  await transact({ address: factory, abi: factoryAbi, functionName: 'getOrCreateWETH9', args });
  const adapter = await read();
  if (adapter === zeroAddress) throw Error('The WETH9 adapter is missing after deployment.');
  return adapter;
}

async function readStorageLayout(client: PublicClient, adapter: Address, blockNumber: bigint, asset: Address): Promise<ERC20Layout> {
  const query = { address: adapter, abi: storageWeightAbi, blockNumber };
  const [balancesSlot, totalSupplySlot] = await Promise.all([
    client.readContract({ ...query, functionName: 'balancesSlot' }),
    client.readContract({ ...query, functionName: 'totalSupplySlot' }).catch(async error => {
      unsupportedRead(error);
      if (!await client.readContract({ ...query, functionName: 'supplyFromAccountBalance' })) throw error;
      return undefined;
    })
  ]);
  return { asset, balancesSlot, totalSupplySlot };
}

export async function readERC20Source(client: PublicClient, adapter: Address, blockNumber: bigint): Promise<ERC20Layout | ViewPolicy> {
  const query = { address: adapter, blockNumber };
  const asset = await client.readContract({ ...query, abi: storageWeightAbi, functionName: 'asset' });
  try { return await readStorageLayout(client, adapter, blockNumber, asset); }
  catch (error) {
    unsupportedRead(error);
    const [verifier, imageId] = await Promise.all([
      client.readContract({ ...query, abi: viewWeightAbi, functionName: 'verifier' }),
      client.readContract({ ...query, abi: viewWeightAbi, functionName: 'imageId' })
    ]);
    return { asset, verifier, imageId };
  }
}

/** An omitted holder selects the reported supply slot used for supply-relative quorum. */
export async function proveERC20Weight(client: PublicClient, transact: SubmitProof, adapter: Address,
  close: bigint, holder?: Address): Promise<string> {
  const head = await closedHead(client, close);
  const contract = { address: adapter, abi: storageWeightAbi };
  const read = () => holder
    ? client.readContract({ ...contract, functionName: 'balanceOfAt', args: [holder, close] })
    : client.readContract({ ...contract, functionName: 'totalSupplyAt', args: [close] });
  const confirmed = (value: bigint) => `ERC-20 ${holder ? 'balance for ' + holder : 'supply'} proven at block ${close} (${value} base units).`;
  const cached = await cachedWeight(read);
  if (cached !== undefined) return confirmed(cached);

  const [layout, root] = await Promise.all([
    readERC20Source(client, adapter, head), client.readContract({ ...contract, functionName: 'storageRoots', args: [close] })
  ]);
  if (!('balancesSlot' in layout)) throw Error('This adapter needs an authenticated ERC-20 view receipt.');
  const { asset, balancesSlot, totalSupplySlot } = layout;
  const key = holder ? balanceKey(holder, balancesSlot) : totalSupplySlot === undefined ? undefined : toHex(totalSupplySlot, { size: 32 });
  const snapshot = root === zeroHash ? await closingHeader(client, adapter, close, head) : undefined;
  const witness = await client.getProof({ address: asset, storageKeys: key ? [key] : [], blockNumber: close })
    .catch((cause: unknown) => { throw Error(`The RPC could not provide token storage proofs for block ${close}. A node with historical proof data is required.`, { cause }); });
  let nodes: Hex[] | undefined;
  if (key) {
    const slot = witness.storageProof.find(row => BigInt(row.key) === BigInt(key));
    if (!slot) throw Error('The RPC omitted the requested token storage slot.');
    nodes = expandProofNodes(slot.proof, keccak256(key));
    if (keccak256(nodes[0] ?? '0x80') !== (snapshot ? witness.storageHash : root)) throw Error('The token storage proof belongs to a different storage root.');
  }
  if (snapshot) {
    const account = expandProofNodes(witness.accountProof, keccak256(asset));
    if (keccak256(account[0] ?? '0x80') !== snapshot.root) throw Error('The token account proof belongs to a different state root.');
    await transact({ ...contract, functionName: 'proveToken', args: [close, snapshot.header, account] });
  }
  if (nodes) {
    if (holder) await transact({ ...contract, functionName: 'proveBalance', args: [close, holder, nodes] });
    else await transact({ ...contract, functionName: 'proveSupply', args: [close, nodes] });
  }
  return confirmed(await read());
}
