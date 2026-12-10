import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, parseAbiItem, zeroAddress } from 'viem';
import { foundry } from 'viem/chains';
import type { Address, Hash } from 'viem';

const run = promisify(execFile);
const names = ['MiniMeTokenFactory', 'MiniMeToken', 'TestStatusNetwork', 'DelegationBase',
  'DelegationInit', 'DelegationFactory', 'ProposalBase', 'ProposalInit', 'ProposalFactory', 'DemocracyFactory'] as const;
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
  const [sender] = await createWalletClient({ chain: foundry, transport }).getAddresses();
  if (!sender) throw new Error('Anvil has no unlocked deployer');

  // Local nodes can share a chain ID. Keep each run's receipts and recovery files together.
  const runDir = await mkdtemp(join(tmpdir(), 'topic-democracy-deploy-'));
  const broadcast = join(runDir, 'broadcast');
  try {
    await run('forge', ['script', 'script/DeployLocal.s.sol:DeployLocal', '--rpc-url', rpcUrl,
      '--sender', sender, '--unlocked', '--broadcast', '--slow', '--non-interactive'],
    {
      env: {
        ...process.env,
        FOUNDRY_BROADCAST: broadcast,
        FOUNDRY_CACHE_PATH: join(runDir, 'cache'),
        FOUNDRY_OUT: join(runDir, 'out')
      },
      windowsHide: true
    });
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
    const manifest = { chainId, deploymentBlock: Number(blockNumber), rpcUrl,
      addresses: { ...addresses, Democracy: getAddress(democracy) } };
    await mkdir(dirname(manifestPath), { recursive: true });
    const draftDir = await mkdtemp(join(dirname(manifestPath), '.deployment-'));
    const draft = join(draftDir, 'manifest.json');
    try {
      await writeFile(draft, JSON.stringify(manifest, null, 2) + '\n');
      await rename(draft, manifestPath);
    } finally {
      await rm(draftDir, { recursive: true, force: true });
    }
    return manifest;
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const path = 'deployments/31337.json';
  await deployLocal(process.env.ANVIL_RPC_URL ?? 'http://127.0.0.1:8545', path);
  console.log(`Local deployment recorded in ${path}`);
}
