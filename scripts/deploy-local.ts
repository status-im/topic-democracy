import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, constants, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createPublicClient, createWalletClient, getAddress, http, isAddress } from 'viem';
import { foundry } from 'viem/chains';
import type { Address } from 'viem';

const run = promisify(execFile);
const names = ['MiniMeTokenFactory', 'MiniMeToken', 'TestStatusNetwork', 'DelegationBase',
  'DelegationInit', 'DelegationFactory', 'ProposalBase', 'ProposalInit', 'ProposalFactory', 'Democracy'] as const;

// The draft must share the destination filesystem for atomic publication.
// Keep receipts separate, even when concurrent Anvil nodes use the same chain ID.
export async function publishDeployment<T>(manifestPath: string, deploy: (runDir: string) => Promise<T>) {
  const dir = dirname(manifestPath);
  await mkdir(dir, { recursive: true });
  const target = await lstat(manifestPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (target) {
    if (!target.isFile()) throw new Error(`Expected a manifest file at ${manifestPath}`);
    await access(manifestPath, constants.W_OK);
  }

  const draftDir = await mkdtemp(join(dir, '.deployment-'));
  const draft = join(draftDir, 'manifest.json');
  try {
    await writeFile(draft, '', { flag: 'wx' });
    const runDir = await mkdtemp(join(tmpdir(), 'topic-democracy-deploy-'));
    let keepReceipts = false;
    try {
      const manifest = await deploy(runDir);
      await writeFile(draft, JSON.stringify(manifest, null, 2) + '\n');
      await rename(draft, manifestPath);
      return manifest;
    } catch (cause) {
      const broadcast = join(runDir, 'broadcast');
      keepReceipts = existsSync(broadcast);
      if (keepReceipts) {
        throw new Error(`Deployment failed. Check the receipts in ${broadcast} before retrying.`, { cause });
      }
      throw cause;
    } finally {
      if (!keepReceipts) {
        await rm(runDir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(draftDir, { recursive: true, force: true });
  }
}

export async function deployLocal(rpcUrl: string, manifestPath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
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

  return publishDeployment(manifestPath, async runDir => {
    const broadcast = join(runDir, 'broadcast');
    signal?.throwIfAborted();
    await run('forge', ['script', 'script/DeployLocal.s.sol:DeployLocal', '--rpc-url', rpcUrl,
      '--sender', sender, '--unlocked', '--broadcast', '--slow', '--non-interactive'],
    {
      env: {
        ...process.env,
        FOUNDRY_BROADCAST: broadcast,
        FOUNDRY_CACHE_PATH: join(runDir, 'cache'),
        FOUNDRY_OUT: join(runDir, 'out')
      },
      signal, timeout: 90_000, killSignal: 'SIGKILL', windowsHide: true
    });
    const path = join(broadcast, 'DeployLocal.s.sol', String(chainId), 'run-latest.json');
    const { transactions } = JSON.parse(await readFile(path, 'utf8')) as {
      transactions: { transactionType: string; contractName: string; contractAddress: string }[]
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
    return { chainId, addresses };
  });
}

if (import.meta.main) {
  const path = 'deployments/31337.json';
  await deployLocal(process.env.ANVIL_RPC_URL ?? 'http://127.0.0.1:8545', path);
  console.log(`Local deployment recorded in ${path}`);
}
