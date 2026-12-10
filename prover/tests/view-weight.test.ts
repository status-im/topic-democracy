import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { getContract, parseAbi, sha256, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';

const run = promisify(execFile);
test('a relayer proves a proxy ERC-20 computed supply by executing its closing-block view', async t => {
  const { client, rpcUrl, mined, deploy } = await startProofChain(t);
  const [deployer, holder] = await client.getAddresses();
  const binary = process.env.TOPIC_WEIGHT_PROVER ?? 'weight-prover';
  const image = (await run(binary, ['image-id'])).stdout.trim() as Hex;
  assert.ok(process.env.TOPIC_VERIFIER_ARTIFACT, 'Set TOPIC_VERIFIER_ARTIFACT to the official verifier build output');
  const artifact = verifierDeployment(await readFile(process.env.TOPIC_VERIFIER_ARTIFACT, 'utf8'));
  const verifier = (await mined(client.deployContract({ account: deployer, ...artifact }))).contractAddress!;
  const ledger = await deploy('MinimalProxy', [await deploy('WrappedLedgerFixture')], 'ERC1167');
  const adapter = getContract({ client, address: await deploy('ERC20ViewWeight', [ledger, verifier, image]), abi: parseAbi([
    'function pinBlock(uint256)', 'function totalSupplyAt(uint256) view returns(uint256)',
    'function weightJournalDigest(uint256,address,bool,uint256) view returns(bytes32)',
    'function submitWeight(uint256,address,bool,uint256,bytes)'
  ]) });
  const token = getContract({ client, address: ledger, abi: parseAbi(['function deposit() payable']) });
  const close = (await mined(token.write.deposit({ account: holder, value: 32n }))).blockNumber;
  await mined(token.write.deposit({ account: holder, value: 64n }));
  await mined(adapter.write.pinBlock([close], { account: deployer }));
  const tmp = await mkdtemp(join(tmpdir(), 'topic-weight-proof-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const output = join(tmp, 'proof.json');
  const mode = process.env.TOPIC_PROVER_MODE === 'execute' ? 'execute' : 'prove';
  // The balance branch and supply branch have different keys even when the values happen to match.
  await run(binary, ['execute', rpcUrl, '31337', adapter.address, close.toString(), holder, output]);
  const balance = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(sha256(balance.journal), await adapter.read.weightJournalDigest([close, holder, false, 32n]));
  const start = performance.now();
  const { stderr } = await run(binary, [mode, rpcUrl, '31337', adapter.address, close.toString(), 'supply', output], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stderr.split('\n').filter(line => /^(Historical state preflight|Guest execution|Groth16 proving)/.test(line))) t.diagnostic(line);
  const proof = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(sha256(proof.journal), await adapter.read.weightJournalDigest([close, zeroAddress, true, 32n]));
  if (mode === 'execute') return;
  await assert.rejects(adapter.simulate.submitWeight([close, zeroAddress, true, 96n, proof.seal], { account: deployer }));
  const receipt = await mined(adapter.write.submitWeight([close, zeroAddress, true, 32n, proof.seal], { account: deployer }));
  assert.equal(await adapter.read.totalSupplyAt([close]), 32n);
  t.diagnostic(`view proof: ${((performance.now() - start) / 1000).toFixed(1)}s; submitWeight: ${receipt.gasUsed} gas`);
});
