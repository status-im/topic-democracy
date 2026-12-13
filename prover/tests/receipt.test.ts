import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { concatHex, createPublicClient, getContract, http, parseAbi, parseEventLogs, sha256, zeroAddress, zeroHash } from 'viem';
import type { Address, Hex } from 'viem';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { ballot } from '../../utils/signedVote.ts';

const run = promisify(execFile);
const factoryAbi = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)',
  'event InstanceCreated(address instance)']);
const trackAbi = parseAbi(['function pinSnapshot()', 'function finalize()', 'function submitBallots(bytes)', 'function enroll(address[])',
  'function voteDirect(uint8)', 'function countHolders(address[])', 'function tabulated(address) view returns (address)',
  'function delegateOf(address) view returns (address)', 'function unrepresented() view returns (uint256)',
  'function submitTallyProof(bytes,uint256,uint256,uint256,uint256,uint256)', 'function result() view returns (uint8)',
  'function assertTally(uint256[5],string,address) payable', 'function challengeTally(bytes32,address) payable',
  'function claimId() view returns (bytes32)', 'function credits(address) view returns (uint256)', 'function phase() view returns (uint8)',
  'function results(uint8) view returns (uint256)', 'function journalDigest(uint256[5]) view returns (bytes32)']);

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
  const signed = await client.signTypedData({ account: delegate, ...ballot(await client.getChainId(), instance, 2) });
  await mined(track.write.submitBallots([concatHex(['0x02', signed])], { account: relayer }));
  await mineTo(start + 6n);
  await mined(track.write.pinSnapshot({ account: relayer }));
  const { election, report } = await exportElection(local, instance);
  const expected = asset === 'ETH' ? await client.getBalance({ address: holder, blockNumber: start + 5n }) : 73n;
  assert.ok(expected > 0n);
  assert.equal(report.approve, expected);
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
  await writeFile(input, JSON.stringify(election));
  const before = performance.now();
  const { stderr } = await run(binary, [executeOnly ? 'execute' : 'prove', rpcUrl, input, output], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stderr.split('\n').filter(line => /^(Historical state preflight|Guest execution|Groth16 proving)/.test(line))) t.diagnostic(line);
  const seconds = ((performance.now() - before) / 1000).toFixed(1);
  const proof = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(proof.imageId, image);
  const totals = proof.totals.map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
  assert.deepEqual(totals, [expected, 0n, 0n, 0n, expected]);
  assert.equal(sha256(proof.journal), await track.read.journalDigest([totals]));
  if (executeOnly) { assert.equal(proof.seal, null); t.diagnostic(`guest execution: ${seconds}s`); return; }
  await assert.rejects(track.simulate.submitTallyProof([proof.seal, 0n, expected, 0n, 0n, expected], { account: relayer }));
  const accepted = await mined(track.write.submitTallyProof([proof.seal, ...totals], { account: relayer }));
  if (optimistic) {
    assert.equal(await track.read.phase(), 5);
    assert.equal(await track.read.credits([sender]), 0n);
    assert.equal(await track.read.credits([delegate]), 4n);
    assert.equal(await track.read.credits([relayer]) + await track.read.credits([holder]), 8n);
  }
  await mineTo(start + 10n);
  await mined(track.write.finalize({ account: relayer }));
  assert.equal(await track.read.result(), 2);
  t.diagnostic(`proof: ${seconds}s, ${(proof.seal.length - 2) / 2} bytes; submitTallyProof: ${accepted.gasUsed} gas`);
});

test('the guest and recount follow the first voting default at the same closing block', async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const local = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [sender, holder, ceo, swarm, curator, overrideHolder, personal, self, cycleA, cycleB] = await client.getAddresses();
  const token = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Voters', 0, 'V', true]);
  for (const args of [[holder, 100n], [overrideHolder, 13n], [self, 5n], [cycleA, 7n]] as const) {
    await mined(client.writeContract({ account: sender, address: token, abi: parseAbi(['function generateTokens(address,uint256) returns(bool)']),
      functionName: 'generateTokens', args, gas: 250_000n }));
  }
  const graphFactory = getContract({ client, address: await deploy('DelegationFactory', [await deploy('Delegation')]),
    abi: parseAbi(['function createDelegation(address,address,address) returns (address)', 'event InstanceCreated(address instance)']) });
  let graph: Address = zeroAddress;
  for (const voter of [ceo, swarm, curator]) {
    const { logs } = await mined(graphFactory.write.createDelegation([graph, sender, voter], { account: sender }));
    graph = parseEventLogs({ logs, abi: graphFactory.abi, eventName: 'InstanceCreated' })[0].args.instance;
  }
  const child = getContract({ client, address: graph, abi: parseAbi(['function delegate(address)', 'function setDefaultDelegate(address)']) });
  for (const [account, to] of [[overrideHolder, personal], [self, self], [cycleA, cycleB], [cycleB, cycleA]]) {
    await mined(child.write.delegate([to], { account }));
  }

  const factory = getContract({ client, address: await deploy('PackedProposalFactory', [token, zeroAddress, zeroHash]), abi: factoryAbi });
  const scenarios = [[ceo, swarm, curator, personal], [ceo, personal], [swarm, curator, personal], [curator, personal], []];
  const start = await client.getBlockNumber() + BigInt(scenarios.length) + 1n;
  const duration = BigInt(scenarios.flat().length);
  const tracks = [];
  for (const voters of scenarios) {
    const { logs } = await mined(factory.write.createProposal([token, graph, zeroHash, 30n, start, duration, 2], { account: sender }));
    const address = parseEventLogs({ logs, abi: factoryAbi, eventName: 'InstanceCreated' })[0].args.instance;
    tracks.push({ voters, track: getContract({ client, address, abi: trackAbi }) });
  }
  await mineTo(start);
  for (const { voters, track } of tracks) {
    // The highest-priority participant approves. Every other participant rejects.
    for (const account of voters) await mined(track.write.voteDirect([account === voters[0] ? 2 : 1], { account }));
  }
  // Each vote mines one block. Reset both choices immediately after the common close.
  assert.equal(await client.getBlockNumber(), start + duration);
  await mined(child.write.setDefaultDelegate([zeroAddress], { account: sender }));
  await mined(child.write.delegate([zeroAddress], { account: overrideHolder }));

  const tmp = await mkdtemp(join(tmpdir(), 'topic-democracy-defaults-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const input = join(tmp, 'election.json'), output = join(tmp, 'result.json');
  for (const { voters, track } of tracks) {
    await mined(track.write.pinSnapshot({ account: sender }));
    const { election, report } = await exportElection(local, track.address);
    assert.ok(election.nodes.includes(zeroAddress));
    await mined(track.write.countHolders([election.holders], { account: sender }));
    const expected = voters[0] ?? zeroAddress;
    if (voters.length) assert.equal(await track.read.delegateOf([holder]), expected);
    else await assert.rejects(track.read.delegateOf([holder]), /No delegate voted/);
    assert.equal(await track.read.tabulated([holder]), expected);
    const totals = [await track.read.results([2]), await track.read.results([1]), await track.read.results([3]),
      await track.read.unrepresented(), report.eligibleWeight] as const;
    assert.deepEqual(totals, voters.length ? [100n, 13n, 0n, 12n, 125n] : [0n, 0n, 0n, 125n, 125n]);
    await writeFile(input, JSON.stringify(election));
    await run(process.env.TOPIC_PROVER ?? 'topic-prover', ['execute', rpcUrl, input, output]);
    const guest = JSON.parse(await readFile(output, 'utf8'));
    assert.deepEqual(guest.totals.map(BigInt), totals);
    assert.equal(sha256(guest.journal), report.journalDigest);
    assert.equal(report.journalDigest, await track.read.journalDigest([totals]));
  }
});
