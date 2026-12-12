import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { cpus, platform } from 'node:os';
import { createInterface } from 'node:readline';
import {
  concatHex, createTestClient, decodeFunctionData, encodeAbiParameters, getContract, http, keccak256, parseAbi,
  parseEventLogs, publicActions, recoverTypedDataAddress, size, toHex, walletActions, zeroAddress, zeroHash
} from 'viem';
import type { Abi, Address, Hash, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { ballot } from '../utils/signedVote.ts';

// Run after `forge build`: node scripts/benchmark-inbox.ts [10000,100000,1000000]
const checkpoints = (process.argv[2] ?? '10000,100000,1000000').split(',').map(Number);
if (!checkpoints.length || checkpoints.some((n, i) => !Number.isSafeInteger(n) || n < 1 || n > 1_000_000 ||
  (i > 0 && n <= checkpoints[i - 1]))) throw Error('Use increasing cumulative record counts up to 1000000');
const batchSize = 512;
const signers = 512;
const chainId = 31337;
const hardfork = 'osaka';
const blockGasLimit = 60_000_000;
const inbox = parseAbi(['function submitBallots(bytes)', 'function inboxCount() view returns (uint256)',
  'function batchCount() view returns (uint256)', 'function inboxDigest() view returns (bytes32)',
  'function voteBlockEnd() view returns (uint256)', 'event BallotBatch(uint256 indexed batch,bytes32 indexed bodyHash,bytes records)']);
const instance = parseAbi(['event InstanceCreated(address instance)']);
const node = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--hardfork', hardfork,
  '--chain-id', String(chainId), '--timestamp', '1800000000', '--gas-limit', String(blockGasLimit),
  '--enable-tx-gas-limit', '--prune-history', '16', '--transaction-block-keeper', '16'],
  { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
const stopped = once(node, 'close');
const lines = createInterface({ input: node.stdout });
const first = new Promise<string>((resolve, reject) => {
  lines.on('line', line => {
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
    if (port) resolve('http://127.0.0.1:' + port);
  });
  node.once('error', reject);
  node.once('close', () => reject(Error('Anvil exited before opening its local RPC')));
});

async function measure(rpc: string) {
  const client = createTestClient({ mode: 'anvil', chain: foundry, cacheTime: 0, pollingInterval: 20, transport: http(rpc) })
    .extend(publicActions).extend(walletActions);
  const [payer] = await client.getAddresses();
  async function receipt(hash: Promise<Hash>) {
    const mined = await client.waitForTransactionReceipt({ hash: await hash });
    assert.equal(mined.status, 'success', `Transaction ${mined.transactionHash} used ${mined.gasUsed} gas and reverted`);
    return mined;
  }
  async function deploy(name: string, args: unknown[] = []) {
    const artifact = JSON.parse(await readFile(new URL(`../out/${name}.sol/${name}.json`, import.meta.url), 'utf8')) as
      { abi: Abi; bytecode: { object: Hex } };
    const mined = await receipt(client.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args, account: payer, gas: 12_000_000n }));
    assert.ok(mined.contractAddress);
    return mined.contractAddress;
  }
  async function created(hash: Promise<Hash>): Promise<Address> {
    const logs = parseEventLogs({ abi: instance, eventName: 'InstanceCreated', logs: (await receipt(hash)).logs });
    assert.equal(logs.length, 1);
    return logs[0].args.instance;
  }
  const token = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Benchmark', 18, 'BENCH', true]);
  const delegations = getContract({ client, address: await deploy('DelegationFactory', [await deploy('Delegation')]),
    abi: parseAbi(['function createDelegation(address) returns (address)']) });
  const delegation = await created(delegations.write.createDelegation([zeroAddress], { account: payer }));
  const factory = getContract({ client, address: await deploy('PackedProposalFactory', [token, zeroAddress, zeroHash]),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
  const last = checkpoints.at(-1)!;
  const period = BigInt(Math.ceil(last / batchSize) + checkpoints.length + 8);
  const start = await client.getBlockNumber() + 1n;
  const address = await created(factory.write.createProposal([token, delegation, zeroHash, 20n, start, period, 2], { account: payer }));
  const proposal = getContract({ client, address, abi: inbox });
  const corpus: Hex[] = [];
  for (let i = 0; i < signers; ++i) {
    // Deterministic public fixture keys, with one distinct recoverable signed ballot per key.
    const signer = privateKeyToAccount(toHex(i + 1, { size: 32 }));
    const choice = i % 2 ? 1 : 2;
    const typed = ballot(chainId, address, choice);
    const signature = await signer.signTypedData(typed);
    assert.equal(await recoverTypedDataAddress({ ...typed, signature }), signer.address);
    corpus.push(concatHex([toHex(choice, { size: 1 }), signature]));
  }
  assert.equal(new Set(corpus).size, signers);
  const version = execFileSync('anvil', ['--version'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
  console.log(JSON.stringify({ chainId, hardfork, blockGasLimit, node: process.version, os: platform(), cpu: cpus()[0].model,
    anvil: version, signers, batchSize, track: address, start: String(start), votingBlocks: String(period) }));
  let count = 0, batches = 0, calldataBytes = 0, gas = 0n, digest: Hex = zeroHash;
  const begin = performance.now();
  for (const target of checkpoints) {
    while (count < target) {
      const length = Math.min(batchSize, target - count);
      const records = concatHex(Array.from({ length }, (_, i) => corpus[(count + i) % signers]));
      const mined = await receipt(proposal.write.submitBallots([records], { account: payer, gas: 4_000_000n }));
      const tx = await client.getTransaction({ hash: mined.transactionHash });
      assert.equal(tx.blockHash, mined.blockHash);
      const decoded = decodeFunctionData({ abi: inbox, data: tx.input });
      assert.equal(decoded.functionName, 'submitBallots');
      assert.deepEqual(decoded.args, [records]);
      const [published] = parseEventLogs({ abi: inbox, eventName: 'BallotBatch', logs: mined.logs });
      assert.equal(published.args.batch, BigInt(batches));
      assert.equal(published.args.records, records);
      const bodyHash = keccak256(records);
      assert.equal(published.args.bodyHash, bodyHash);
      digest = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'uint256' }],
        [digest, 1, bodyHash, BigInt(length)]));
      count += length;
      ++batches;
      calldataBytes += size(tx.input);
      gas += mined.gasUsed;
    }
    const height = await client.getBlockNumber();
    assert.equal(await proposal.read.inboxCount({ blockNumber: height }), BigInt(target));
    assert.equal(await proposal.read.batchCount({ blockNumber: height }), BigInt(batches));
    assert.equal(await proposal.read.inboxDigest({ blockNumber: height }), digest);
    console.log(JSON.stringify({ records: count, transactions: batches, packedBytes: count * 66, calldataBytes, gas: String(gas),
      gasPerRecord: Number(gas) / count, seconds: (performance.now() - begin) / 1000, height: String(height), inboxDigest: digest }));
  }
  const close = await proposal.read.voteBlockEnd();
  await client.mine({ blocks: Number(close + 1n - await client.getBlockNumber()) });
  await assert.rejects(proposal.simulate.submitBallots([corpus[0]], { account: payer }), /Voting ended/);
  assert.equal(await proposal.read.inboxCount(), BigInt(count));
  assert.equal(await proposal.read.inboxDigest(), digest);
  console.log(JSON.stringify({ closedAt: String(close), canonicalCloseHash: (await client.getBlock({ blockNumber: close })).hash,
    sealedRecords: count, sealedDigest: digest }));
}

try { await measure(await first); }
finally { node.kill(); await stopped; }
