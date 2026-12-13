import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { concatHex, createPublicClient, getAddress, getContract, http, parseAbi, parseEventLogs, sha256, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import type { SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { factoryAbi } from '../../test/integration/proposalFactoryAbi.ts';
import { ballot } from '../../utils/signedVote.ts';

const run = promisify(execFile);
const trackAbi = parseAbi(['function pinSnapshot()', 'function finalize()', 'function submitBallots(bytes)', 'function enroll(address[])',
  'function processBatch(uint256,bytes)', 'function countHolders(address[])', 'function quorumSupply() view returns (uint256)', 'error MissingWeight()',
  'function submitTallyProof(bytes,uint256,uint256,uint256,uint256,uint256)', 'function result() view returns (uint8)',
  'function assertTally(uint256[5],string,address) payable', 'function challengeTally(bytes32,address) payable',
  'function claimId() view returns (bytes32)', 'function credits(address) view returns (uint256)', 'function phase() view returns (uint8)',
  'function results(uint8) view returns (uint256)', 'function journalDigest(uint256[5]) view returns (bytes32)']);

const variants = ['MiniMe', 'ERC20', 'ERC20 with exceptions', 'ETH', 'optimistic ETH'] as const;
for (const variant of variants) test(`a signed delegated ${variant} tally verifies against the closing state`, async t => {
  const optimistic = variant === 'optimistic ETH';
  const filteredERC20 = variant === 'ERC20 with exceptions';
  const asset = optimistic ? 'ETH' : filteredERC20 ? 'ERC20' : variant;
  const ignoreDelegateBalance = asset === 'MiniMe' || optimistic || filteredERC20;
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
    await mined(client.writeContract({ address: source, abi: parseAbi(['function generateTokens(address,uint256) returns(bool)']),
      functionName: 'generateTokens', args: [delegate, 900n], account: sender }));
  } else if (asset === 'ETH') {
    source = await deploy('NativeETHWeight');
  } else {
    const token = getContract({ client, address: await deploy('TestToken'), abi: parseAbi(['function mint(uint256)']) });
    await mined(token.write.mint([73n], { account: holder }));
    if (filteredERC20) await mined(token.write.mint([900n], { account: delegate }));
    source = await deploy('ERC20StorageWeight', [token.address, 1n, 0n]);
  }
  const graph = await deploy('Delegation');
  await mined(client.writeContract({ account: holder, address: graph, abi: parseAbi(['function delegate(address)']), functionName: 'delegate', args: [delegate] }));
  const factory = optimistic ? await deploy('OptimisticProposalFactory', [source, true, verifier, image, zeroAddress, 8n, 4n, 12n, 20n, delegate]) :
    asset === 'MiniMe' ? await deploy('PackedProposalFactory', [source, verifier, executeOnly ? zeroHash : image]) :
    executeOnly ? await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory') :
    await deploy('VerifiedEnrolledProposalFactory', [source, verifier, image], 'PackedProposalFactory');
  const exceptions = ignoreDelegateBalance ? await deploy('QuorumExceptions', [[delegate]]) : undefined;
  const start = await client.getBlockNumber() + 3n, close = start + 5n;
  const proposals = getContract({ client, address: factory, abi: factoryAbi });
  const args = [source, graph, zeroHash, 4n, start, 5n, filteredERC20 ? 1 : 2] as const;
  const receipt = await mined(exceptions
    ? proposals.write.createProposalWithExceptions([...args, exceptions], { account: sender })
    : proposals.write.createProposal(args, { account: sender }));
  const [{ args: { instance } }] = parseEventLogs({ logs: receipt.logs, abi: factoryAbi, eventName: 'InstanceCreated' });
  const track = getContract({ address: instance, abi: trackAbi, client });
  await mineTo(start);
  if (asset !== 'MiniMe') await mined(track.write.enroll([ignoreDelegateBalance ? [holder, delegate] : [holder]], { account: relayer }));
  const signed = await client.signTypedData({ account: delegate, ...ballot(await client.getChainId(), instance, 2) });
  const records = concatHex(['0x02', signed]);
  await mined(track.write.submitBallots([records], { account: relayer }));
  await mineTo(close + 1n);
  await mined(track.write.pinSnapshot({ account: relayer }));
  const { election, report } = await exportElection(local, instance);
  assert.equal(election.token, ignoreDelegateBalance ? instance : getAddress(source));
  const expected = asset === 'ETH' ? await client.getBalance({ address: holder, blockNumber: close }) : 73n;
  assert.ok(expected > 0n);
  assert.equal(report.approve, expected);
  if (filteredERC20) {
    assert.equal(report.supply, expected);
    assert.equal(report.approved, true);
  }
  if (optimistic) {
    await mined(track.write.assertTally([[0n, expected, 0n, 0n, expected], 'canonical-inbox', sender], { account: sender, value: 8n }));
    await mined(track.write.challengeTally([await track.read.claimId(), relayer], { account: holder, value: 4n }));
  }
  const tmp = await mkdtemp(join(tmpdir(), 'topic-democracy-receipt-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const input = join(tmp, 'election.json'), output = join(tmp, 'result.json');
  await writeFile(input, JSON.stringify({ ...election, holders: [] }));
  await assert.rejects(run(binary, ['execute', rpcUrl, input, output]));
  // Without the signed delegate, even a complete edge set can only attest a different inbox.
  await writeFile(input, JSON.stringify({ ...election, inbox: [], nodes: [holder, delegate, zeroAddress] }));
  await run(binary, ['execute', rpcUrl, input, output]);
  const omitted = JSON.parse(await readFile(output, 'utf8'));
  assert.notEqual(sha256(omitted.journal), await track.read.journalDigest([[0n, 0n, 0n, expected, expected]]));
  if (optimistic || filteredERC20) {
    // The enrolled set still contains the delegate. A raw-source proof can count their
    // balance, but cannot match this track's journal even for that proof's own totals.
    await writeFile(input, JSON.stringify({ ...election, token: source }));
    await run(binary, ['execute', rpcUrl, input, output]);
    const raw = JSON.parse(await readFile(output, 'utf8'));
    const unfiltered = raw.totals.map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
    if (filteredERC20) assert.deepEqual(unfiltered, [973n, 0n, 0n, 0n, 973n]);
    else assert.ok(unfiltered[0] > expected);
    assert.notEqual(sha256(raw.journal), await track.read.journalDigest([unfiltered]));
  }
  await writeFile(input, JSON.stringify(election));
  const before = performance.now();
  const { stderr } = await run(binary, [executeOnly ? 'execute' : 'prove', rpcUrl, input, output], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stderr.split('\n').filter(line => /^(Historical state preflight|Guest execution|Groth16 proving)/.test(line))) t.diagnostic(line);
  const seconds = ((performance.now() - before) / 1000).toFixed(1);
  const proof = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(proof.imageId, image);
  const totals = proof.totals.map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
  assert.deepEqual(totals, [expected, 0n, 0n, 0n, expected]);
  assert.equal(sha256(proof.journal), report.journalDigest);
  assert.equal(sha256(proof.journal), await track.read.journalDigest([totals]));
  const submit: SubmitProof = call => mined(client.writeContract({ ...call, account: relayer }));
  if (executeOnly) {
    assert.equal(proof.seal, null);
    t.diagnostic(`guest execution: ${seconds}s`);
    if (!filteredERC20) return;
    // Without a seal, compare the guest with the on-chain recount before finalizing.
    await proveERC20Weight(local, submit, source, close, holder);
    await mined(track.write.processBatch([0n, records], { account: relayer }));
    await mined(track.write.countHolders([election.holders], { account: relayer }));
    assert.equal(await track.read.results([2]), totals[0]);
  } else {
    await assert.rejects(track.simulate.submitTallyProof([proof.seal, 0n, expected, 0n, 0n, expected], { account: relayer }));
    const accepted = await mined(track.write.submitTallyProof([proof.seal, ...totals], { account: relayer }));
    if (optimistic) {
      assert.equal(await track.read.phase(), 5);
      assert.equal(await track.read.credits([sender]), 0n);
      assert.equal(await track.read.credits([delegate]), 4n);
      assert.equal(await track.read.credits([relayer]) + await track.read.credits([holder]), 8n);
    }
    t.diagnostic(`proof: ${seconds}s, ${(proof.seal.length - 2) / 2} bytes; submitTallyProof: ${accepted.gasUsed} gas`);
  }
  await mineTo(close + 5n);
  if (filteredERC20) {
    // Absolute quorum needs both the raw closing supply and the excluded reserve's balance.
    await proveERC20Weight(local, submit, source, close);
    await assert.rejects(track.simulate.finalize({ account: relayer }), /MissingWeight/);
    await proveERC20Weight(local, submit, source, close, delegate);
    assert.equal(await track.read.quorumSupply(), expected);
  }
  await mined(track.write.finalize({ account: relayer }));
  assert.equal(await track.read.result(), 2);
});
