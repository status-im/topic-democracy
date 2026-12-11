import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, isHex, parseAbiItem, zeroAddress, zeroHash } from 'viem';
import { relayEndpoint } from '../app/config.ts';
import { verifierDeployment } from '../utils/riscZeroVerifier.ts';
import { foundry } from 'viem/chains';
import type { Address, Hash, Hex } from 'viem';

const run = promisify(execFile);
const names = ['MiniMeTokenFactory', 'MiniMeToken', 'TestStatusNetwork', 'Delegation',
  'DelegationFactory', 'Proposal', 'ProposalFactory', 'DemocracyFactory', 'NativeETHWeight', 'ERC20StorageWeightFactory',
  'PackedProposalFactory', 'EnrolledProposalFactory'] as const;
const spawned = parseAbiItem('event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)');

export async function deployLocal(rpcUrl: string, manifestPath: string) {
  const url = new URL(rpcUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') {
    throw new Error('Use a local Anvil HTTP endpoint');
  }
  const transport = http(rpcUrl);
  const client = createPublicClient({ chain: foundry, transport });
  const chainId = await client.getChainId();
  const version = await client.request({ method: 'web3_clientVersion' });
  if (chainId !== foundry.id || !version.toLowerCase().includes('anvil')) {
    throw new Error('DeployLocal requires an Anvil node with chain ID 31337');
  }
  const wallet = createWalletClient({ chain: foundry, transport });
  const [sender] = await wallet.getAddresses();
  if (!sender) throw new Error('Anvil has no unlocked deployer');
  const env = { ...process.env };
  delete env.RELAYER_PRIVATE_KEY;
  const relayerUrl = env.RELAYER_PUBLIC_URL ? relayEndpoint(env.RELAYER_PUBLIC_URL) : undefined;
  const viewWeightImageId = env.TOPIC_WEIGHT_IMAGE_ID;
  const tallyImageId = env.TOPIC_TALLY_IMAGE_ID;
  const privateAdmissionImageId = env.TOPIC_PRIVATE_ADMISSION_IMAGE_ID;
  const privateTallyImageId = env.TOPIC_PRIVATE_TALLY_IMAGE_ID;
  const privateRelayerUrl = env.RELAYER_PRIVATE_PUBLIC_URL ? relayEndpoint(env.RELAYER_PRIVATE_PUBLIC_URL) : undefined;
  if (privateAdmissionImageId !== undefined || privateTallyImageId !== undefined) {
    if (![privateAdmissionImageId, privateTallyImageId].every(id => id && /^0x[\da-f]{64}$/i.test(id) && id !== zeroHash) ||
        privateAdmissionImageId?.toLowerCase() === privateTallyImageId?.toLowerCase()) throw Error('Set two distinct, nonzero private program IDs.');
  }
  const privateBatchImageId = env.TOPIC_PRIVATE_BATCH_IMAGE_ID;
  if (privateBatchImageId !== undefined && (!privateTallyImageId || !/^0x[\da-f]{64}$/i.test(privateBatchImageId) ||
      privateBatchImageId === zeroHash || [privateAdmissionImageId,privateTallyImageId].some(id => id?.toLowerCase() === privateBatchImageId.toLowerCase()))) {
    throw Error('The batch verifier requires a distinct image ID and both private program IDs.');
  }
  if (viewWeightImageId !== undefined && (!isHex(viewWeightImageId, { strict: true }) || viewWeightImageId.length !== 66 || viewWeightImageId === zeroHash)) {
    throw Error('Invalid ERC-20 view program ID');
  }
  if (tallyImageId !== undefined && (!isHex(tallyImageId, { strict: true }) || tallyImageId.length !== 66)) {
    throw Error('Invalid tally program ID');
  }
  if ((privateTallyImageId || (tallyImageId && tallyImageId !== zeroHash)) && !env.TOPIC_TALLY_VERIFIER && env.TOPIC_VERIFIER_ARTIFACT) {
    const artifact = verifierDeployment(await readFile(env.TOPIC_VERIFIER_ARTIFACT, 'utf8'));
    const hash = await wallet.deployContract({ account: sender, ...artifact });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw Error('Could not deploy the local tally verifier');
    env.TOPIC_TALLY_VERIFIER = receipt.contractAddress;
  }

  if (privateTallyImageId && (!env.TOPIC_TALLY_VERIFIER || !isAddress(env.TOPIC_TALLY_VERIFIER) ||
      !(await client.getCode({ address: env.TOPIC_TALLY_VERIFIER }))?.slice(2))) throw Error('Private ballots require a deployed tally verifier.');
  // Public packed factories require a verifier and public image together. Keep private-only configuration separate.
  const manifestVerifier = env.TOPIC_TALLY_VERIFIER;
  if (privateTallyImageId && (!tallyImageId || tallyImageId === zeroHash)) delete env.TOPIC_TALLY_VERIFIER;

  // Use this run's receipts even if another local node has the same chain ID.
  const broadcast = await mkdtemp(join(tmpdir(), 'topic-democracy-broadcast-'));
  try {
    await run('forge', ['script', 'script/DeployLocal.s.sol:DeployLocal', '--rpc-url', rpcUrl,
      '--sender', sender, '--unlocked', '--broadcast', '--slow', '--non-interactive'],
    { env: { ...env, FOUNDRY_BROADCAST: broadcast, FOUNDRY_CACHE_PATH: join(broadcast, 'cache') }, windowsHide: true });
    const path = join(broadcast, 'DeployLocal.s.sol', String(chainId), 'run-latest.json');
    const { transactions } = JSON.parse(await readFile(path, 'utf8')) as {
      transactions: { transactionType: string; contractName: string; contractAddress: string; hash: Hash }[]
    };
    const addresses = {} as Record<typeof names[number], Address>;
    for (const name of names) {
      const tx = transactions.find(tx => tx.transactionType === 'CREATE' && tx.contractName === name);
      if (!tx || !isAddress(tx.contractAddress)) throw new Error(`Deployment missing ${name}`);
      const address = getAddress(tx.contractAddress);
      const code = await client.getCode({ address });
      if (!code || code === '0x') throw new Error(`No code for ${name} at ${address}`);
      addresses[name] = address;
    }
    const deployment = transactions.find(tx => tx.transactionType === 'CREATE' && tx.contractName === 'DemocracyFactory')!;
    const { blockNumber } = await client.getTransactionReceipt({ hash: deployment.hash });
    const originTx = transactions.find(tx => tx.transactionType === 'CALL' &&
      tx.contractAddress.toLowerCase() === addresses.DemocracyFactory.toLowerCase());
    if (!originTx) throw new Error('Missing local democracy launch');
    const origin = await client.getTransactionReceipt({ hash: originTx.hash });
    const events = await client.getLogs({ address: addresses.DemocracyFactory, event: spawned,
      args: { parent: zeroAddress }, blockHash: origin.blockHash, strict: true });
    const democracy = events.find(event => event.transactionHash === originTx.hash)?.args.democracy;
    if (!democracy || (await client.getCode({ address: democracy }))?.length !== 92) {
      throw new Error('Local democracy clone missing');
    }
    const manifest = { chainId, deploymentBlock: Number(blockNumber), rpcUrl, ...(viewWeightImageId ? { viewWeightImageId } : {}),
      ...(privateTallyImageId ? { privateAdmissionImageId: privateAdmissionImageId as Hex, privateTallyImageId: privateTallyImageId as Hex } : {}),
      ...(privateBatchImageId ? { privateBatchImageId: privateBatchImageId as Hex } : {}),
      ...(privateRelayerUrl ? { privateRelayerUrl } : {}),
      ...(relayerUrl ? { relayerUrl } : {}),
      ...(tallyImageId && tallyImageId !== zeroHash ? { tallyImageId } : {}),
      addresses: { ...addresses, Democracy: getAddress(democracy), ...(manifestVerifier && manifestVerifier !== zeroAddress
        ? { TallyVerifier: getAddress(manifestVerifier) } : {}) } };
    await mkdir(dirname(manifestPath), { recursive: true });
    const draft = `${manifestPath}.${process.pid}.tmp`;
    try {
      await writeFile(draft, JSON.stringify(manifest, null, 2) + '\n');
      await rename(draft, manifestPath);
    } finally {
      await rm(draft, { force: true });
    }
    return manifest;
  } finally {
    await rm(broadcast, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const path = 'deployments/31337.json';
  await deployLocal(process.env.ANVIL_RPC_URL ?? 'http://127.0.0.1:8545', path);
  console.log(`Local deployment recorded in ${path}`);
}
