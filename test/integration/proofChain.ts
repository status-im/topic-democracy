import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createTestClient, encodeDeployData, http, isHex, keccak256, publicActions, walletActions } from 'viem';
import type { Abi, Hash, Hex } from 'viem';
import { foundry } from 'viem/chains';

const run = promisify(execFile);

export async function startProofChain(t: TestContext, options: { chainId?: number; hardfork?: string; maxPersistedStates?: number } = {}) {
  const { chainId = 31337, hardfork = 'cancun', maxPersistedStates } = options;
  const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--hardfork', hardfork,
    '--chain-id', String(chainId), ...(maxPersistedStates ? ['--max-persisted-states', String(maxPersistedStates)] : [])],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const closed = once(anvil, 'close');
  t.after(async () => { anvil.kill(); await closed; });
  let rpcUrl: string | undefined;
  for await (const line of createInterface({ input: anvil.stdout })) {
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
    if (port) { rpcUrl = `http://127.0.0.1:${port}`; break; }
  }
  assert.ok(rpcUrl, 'Anvil exited before its RPC endpoint was ready');
  const endpoint = rpcUrl;
  const client = createTestClient({ mode: 'anvil', chain: { ...foundry, id: chainId }, transport: http(endpoint), cacheTime: 0 })
    .extend(publicActions).extend(walletActions);
  const [deployer] = await client.getAddresses();

  async function mined(transaction: Promise<Hash>) {
    const receipt = await client.waitForTransactionReceipt({ hash: await transaction });
    assert.equal(receipt.status, 'success', `Transaction ${receipt.transactionHash} reverted`);
    return receipt;
  }
  async function deploy(name: string, args: readonly unknown[] = [], source = name) {
    const path = new URL(`../../out/${source}.sol/${name}.json`, import.meta.url);
    const { abi, bytecode } = JSON.parse(await readFile(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const contract = { abi, bytecode: bytecode.object, args };
    // Anvil can slightly underestimate creation gas when it fills an unlocked-account transaction.
    const estimate = await client.estimateGas({ account: deployer, data: encodeDeployData(contract) });
    const receipt = await mined(client.deployContract({ ...contract, account: deployer, gas: estimate + estimate / 5n }));
    assert.ok(receipt.contractAddress);
    return receipt.contractAddress;
  }
  async function mineTo(target: bigint) {
    const height = await client.getBlockNumber();
    if (target > height) await client.mine({ blocks: Number(target - height) });
  }
  async function readHeader(height: bigint) {
    const header = (await run('cast', ['block', String(height), '--raw', '--rpc-url', endpoint], { windowsHide: true })).stdout.trim();
    assert.ok(isHex(header));
    assert.equal(keccak256(header), (await client.getBlock({ blockNumber: height })).hash);
    return header;
  }
  return { client, rpcUrl: endpoint, mined, deploy, mineTo, readHeader };
}
