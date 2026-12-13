import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { concatHex, createPublicClient, getContract, http, parseAbi, parseEventLogs, toHex, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { ballot } from '../../utils/signedVote.ts';

const run = promisify(execFile);
const factoryAbi = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)',
  'event InstanceCreated(address instance)']);
const trackAbi = parseAbi(['function pinSnapshot()', 'function finalize()', 'function submitBallots(bytes)', 'function enroll(address[])',
  'function submitTallyProof(bytes,uint256,uint256,uint256,uint256,uint256,uint256)', 'function result() view returns (uint8)',
  'function assertTally(uint256[6],string,address) payable', 'function challengeTally(bytes32,address) payable',
  'function claimId() view returns (bytes32)', 'function credits(address) view returns (uint256)', 'function phase() view returns (uint8)',
  'function voteDirect(uint8)', 'function results(uint8) view returns (uint256)', 'function journalDigest(uint256[6]) view returns (bytes32)']);

for (const variant of ['MiniMe', 'ERC20', 'ETH', 'optimistic ETH'] as const) test(`a signed delegated ${variant} tally verifies against the closing state`, async t => {
  const optimistic = variant === 'optimistic ETH';
  const asset = optimistic ? 'ETH' : variant;
  const binary = process.env.TOPIC_PROVER ?? 'topic-prover';
  const image = (await run(binary, ['image-id'])).stdout.trim() as Hex;
  const executeOnly = process.env.TOPIC_PROVER_MODE === 'execute';
  const osaka = process.env.TOPIC_TEST_OSAKA === '1';
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t, osaka ? { chainId: 1, hardfork: 'osaka' } : undefined);
  const local = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [sender, holder, delegate, relayer] = await client.getAddresses();
  let verifier: Address = zeroAddress;
  if (!executeOnly) {
    assert.ok(process.env.TOPIC_VERIFIER_ARTIFACT, 'Set TOPIC_VERIFIER_ARTIFACT to the official verifier build output');
    const artifact = verifierDeployment(await readFile(process.env.TOPIC_VERIFIER_ARTIFACT, 'utf8'));
    const deployment = await mined(client.deployContract({ account: sender, ...artifact }));
    assert.ok(deployment.contractAddress);
    verifier = deployment.contractAddress;
  }
  if (optimistic && executeOnly) verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  let source: Address;
  if (asset === 'MiniMe') {
    const token = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Voters', 0, 'V', true]);
    const mint = await mined(client.writeContract({ address: token, abi: parseAbi(['function generateTokens(address,uint256) returns(bool)']),
      functionName: 'generateTokens', args: [holder, 73n], account: sender }));
    source = await deploy('MiniMeToken', [zeroAddress, token, mint.blockNumber, 'Child', 0, 'C', true]);
  } else if (asset === 'ETH') {
    source = await deploy('NativeETHWeight');
  } else {
    const token = await deploy('TestToken');
    await mined(client.writeContract({ address: token, abi: parseAbi(['function mint(uint256)']), functionName: 'mint', args: [73n], account: holder }));
    source = await deploy('ERC20StorageWeight', [token, 1n, 0n]);
  }
  const graph = await deploy('Delegation');
  await mined(client.writeContract({ account: holder, address: graph, abi: parseAbi(['function delegate(address)']), functionName: 'delegate', args: [delegate] }));
  const factory = optimistic ? await deploy('OptimisticProposalFactory', [source, true, verifier, image, zeroAddress, 8n, 4n, 12n, 20n, delegate]) :
    asset === 'MiniMe' ? await deploy('PackedProposalFactory', [source, verifier, executeOnly ? zeroHash : image]) :
    executeOnly ? await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory') :
    await deploy('VerifiedEnrolledProposalFactory', [source, verifier, image], 'PackedProposalFactory');
  const start = await client.getBlockNumber() + 3n;
  const receipt = await mined(client.writeContract({ account: sender, abi: factoryAbi, address: factory,
    functionName: 'createProposal', args: [source, graph, zeroHash, 4n, start, 5n, 2] }));
  const [{ args: { instance } }] = parseEventLogs({ logs: receipt.logs, abi: factoryAbi, eventName: 'InstanceCreated' });
  const track = getContract({ address: instance, abi: trackAbi, client });
  await mineTo(start);
  if (asset !== 'MiniMe') await mined(track.write.enroll([[holder]], { account: relayer }));
  // A signed blank by the delegate stops incoming weight. A direct blank by the
  // holder also takes precedence over the delegate's signed approval.
  const choice = optimistic ? 4 : 2;
  const blank = optimistic || asset === 'ERC20';
  if (asset === 'ERC20') await mined(track.write.voteDirect([4], { account: holder }));
  const signed = await client.signTypedData({ account: delegate, ...ballot(await client.getChainId(), instance, choice) });
  await mined(track.write.submitBallots([concatHex([toHex(choice, { size: 1 }), signed])], { account: relayer }));
  await mineTo(start + 6n);
  await mined(track.write.pinSnapshot({ account: relayer }));
  const { election, report } = await exportElection(local, instance);
  const expected = asset === 'ETH' ? await client.getBalance({ address: holder, blockNumber: start + 5n }) : 73n;
  assert.ok(expected > 0n);
  assert.equal(report.approve, blank ? 0n : expected);
  assert.equal(report.blank, blank ? expected : 0n);
  if (optimistic) {
    await mined(track.write.assertTally([[0n, 0n, 0n, 0n, expected, expected], 'canonical-inbox', sender], { account: sender, value: 8n }));
    await mined(track.write.challengeTally([await track.read.claimId(), relayer], { account: holder, value: 4n }));
  }
  const tmp = await mkdtemp(join(tmpdir(), 'topic-democracy-receipt-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const input = join(tmp, 'election.json'), output = join(tmp, 'result.json');
  await writeFile(input, JSON.stringify({ ...election, holders: [] }));
  await assert.rejects(run(binary, ['execute', rpcUrl, input, output]));
  // Omitting ballots changes the inbox commitment even with a complete edge set.
  await writeFile(input, JSON.stringify({ ...election, inbox: [], nodes: [holder, delegate, zeroAddress] }));
  await run(binary, ['execute', rpcUrl, input, output]);
  const omitted = JSON.parse(await readFile(output, 'utf8'));
  const { sha256 } = await import('viem');
  assert.notEqual(sha256(omitted.journal), await track.read.journalDigest([[0n, 0n, 0n, 0n, expected, expected]]));
  await writeFile(input, JSON.stringify(election));
  const before = performance.now();
  const { stderr } = await run(binary, [executeOnly ? 'execute' : 'prove', rpcUrl, input, output], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stderr.split('\n').filter(line => /^(Historical state preflight|Guest execution|Groth16 proving)/.test(line))) t.diagnostic(line);
  const seconds = ((performance.now() - before) / 1000).toFixed(1);
  const proof = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(proof.imageId, image);
  const totals = proof.totals.map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint];
  assert.deepEqual(totals, [report.approve, 0n, 0n, report.blank, 0n, expected]);
  assert.equal(sha256(proof.journal), report.journalDigest);
  assert.equal(sha256(proof.journal), await track.read.journalDigest([totals]));
  if (executeOnly) { assert.equal(proof.seal, null); t.diagnostic(`guest execution: ${seconds}s`); return; }
  await assert.rejects(track.simulate.submitTallyProof([proof.seal, 0n, 0n, 0n, 0n, expected, expected], { account: relayer }));
  const accepted = await mined(track.write.submitTallyProof([proof.seal, ...totals], { account: relayer }));
  if (optimistic) {
    assert.equal(await track.read.phase(), 5);
    assert.equal(await track.read.credits([sender]), 0n);
    assert.equal(await track.read.credits([delegate]), 4n);
    assert.equal(await track.read.credits([relayer]) + await track.read.credits([holder]), 8n);
  }
  await mineTo(start + 10n);
  await mined(track.write.finalize({ account: relayer }));
  assert.equal(await track.read.results([4]), report.blank);
  assert.equal(await track.read.result(), blank ? 1 : 2);
  t.diagnostic(`proof: ${seconds}s, ${(proof.seal.length - 2) / 2} bytes; submitTallyProof: ${accepted.gasUsed} gas`);
});
