import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { concatHex, createPublicClient, encodeAbiParameters, encodeFunctionData, getContract, http, keccak256, parseAbi, parseAbiParameters, parseEventLogs,
  sha256, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { privateCommand } from '../../app/actions-ui/privateInbox.ts';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import { exportPrivateElection } from '../../scripts/export-private-election.ts';
import { exportElection, rules } from '../../scripts/export-election.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';

const factoryAbi = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
  'event InstanceCreated(address instance)']);
const trackAbi = parseAbi(['function setEncryptionKey(bytes32)', 'function configDigest() view returns(bytes32)', 'function enroll(address[])',
  'function submitEncrypted(bytes[],bytes[])', 'function voteEncrypted(bytes,bytes)', 'function pinSnapshot()', 'function finalize()',
  'function result() view returns(uint8)', 'function journalDigest(uint256[5]) view returns(bytes32)',
  'function admissionJournalDigest(uint256,address,bytes32) view returns(bytes32)', 'function submitTallyProof(bytes,uint256,uint256,uint256,uint256,uint256)',
  'event EncryptedBallot(uint256 indexed index,address indexed caller,bytes32 indexed envelopeHash,bytes envelope)']);

function prover(args: string[], input?: unknown) {
  const binary = process.env.TOPIC_PRIVATE_PROVER || 'private-prover';
  const time = process.env.TOPIC_PROVER_TIME; // Optional GNU time path for local peak RSS measurements.
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(time || binary, time ? ['-f', 'Prover process peak RSS: %M KiB', binary, ...args] : args,
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(Error('Private prover ' + args.slice(0, 2).join(' ') + ' failed: ' + stderr));
        else resolve({ stdout: stdout.trim(), stderr });
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

type Envelope = { version: number; chainId: number; track: Address; kind: number; caller: Address; envelope: Hex; seal: Hex | null };
type Totals = [bigint, bigint, bigint, bigint, bigint];

function fixtureSeal(image: Hex, digest: Hex) {
  return encodeAbiParameters(parseAbiParameters('bytes32,bytes32'), [image, digest]);
}

async function enrolledElection(t: TestContext) {
  const mode = process.env.TOPIC_PROVER_MODE === 'execute' ? 'execute' : 'prove';
  const tmp = await mkdtemp(join(tmpdir(), 'topic-private-election-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const secret = join(tmp, 'coordinator.key'), electionFile = join(tmp, 'election.json'), output = join(tmp, 'receipt.json');
  const [admission, tally, key] = await Promise.all([prover(['admission', 'image-id']), prover(['tally', 'image-id']), prover(['keygen', secret])]);
  const admissionImageId = admission.stdout as Hex, tallyImageId = tally.stdout as Hex, encryptionKey = key.stdout as Hex;
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t,
    process.env.TOPIC_TEST_OSAKA === '1' ? { chainId: 1, hardfork: 'osaka' } : undefined);
  const local = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [coordinator, holder, voter, sponsor] = await client.getAddresses();
  let verifier: Address;
  if (mode === 'prove') {
    assert.ok(process.env.TOPIC_VERIFIER_ARTIFACT);
    const artifact = verifierDeployment(await readFile(process.env.TOPIC_VERIFIER_ARTIFACT, 'utf8'));
    const receipt = await mined(client.deployContract({ account: coordinator, ...artifact }));
    assert.ok(receipt.contractAddress);
    verifier = receipt.contractAddress;
  } else {
    verifier = await deploy('PrivateReceiptFixture', [], 'PrivateProposal.t');
  }
  const source = await deploy('NativeETHWeight'), graph = await deploy('Delegation');
  await mined(client.writeContract({ account: holder, address: graph, abi: parseAbi(['function delegate(address)']), functionName: 'delegate', args: [voter] }));
  const factory = await deploy('PrivateProposalFactory', [source, true, verifier, admissionImageId, tallyImageId, coordinator]);
  const start = await client.getBlockNumber() + 3n, close = start + 12n;
  const creation = await mined(client.writeContract({ account: coordinator, address: factory, abi: factoryAbi,
    functionName: 'createProposal', args: [source, graph, zeroHash, 2n, start, 12n, 2] }));
  const [{ args: { instance } }] = parseEventLogs({ logs: creation.logs, abi: factoryAbi, eventName: 'InstanceCreated' });
  const track = getContract({ client, address: instance, abi: trackAbi });
  await mined(track.write.setEncryptionKey([encryptionKey], { account: coordinator }));
  await mineTo(start);
  await mined(track.write.enroll([[holder]], { account: sponsor }));
  const chainId = await client.getChainId(), config = await track.read.configDigest();

  function measurement(label: string, startMs: number, stderr: string) {
    t.diagnostic([label, ((performance.now() - startMs) / 1000).toFixed(1) + 's',
      ...stderr.split('\n').filter(x => /^(Guest execution|Groth16 proving|Prover process peak RSS)/.test(x))].join(' · '));
  }
  t.diagnostic('Pinned admission ' + admissionImageId + ' and tally ' + tallyImageId);
  return { tmp, secret, electionFile, output, mode, admissionImageId, tallyImageId, encryptionKey, client, rpcUrl,
    mined, mineTo, local, coordinator, holder, voter, sponsor, close, instance, track, chainId, config, measurement };
}

test('private delegated ETH votes verify end to end, including a direct override at the deadline', async t => {
  const { tmp, secret, electionFile, output, mode, admissionImageId, tallyImageId, encryptionKey, client, rpcUrl,
    mined, mineTo, local, coordinator, holder, voter, sponsor, close, instance, track, chainId, config, measurement } = await enrolledElection(t);
  async function admit(kind: 0 | 1, choice: 1 | 2) {
    const salt = toHex(randomBytes(32)), caller = kind === 0 ? zeroAddress : voter;
    const signature = kind === 0 ? await client.signTypedData({ account: voter, ...privateCommand(chainId, instance, config, choice, salt) }) : '0x';
    const witness = { chainId, track: instance, action: zeroHash, encryptionKey, admissionImageId, tallyImageId, kind, account: voter, choice, salt, signature };
    const before = performance.now();
    const { stdout, stderr } = await prover(['admission', mode], witness);
    measurement((kind ? 'Direct' : 'Sponsored') + ' local admission', before, stderr);
    const encrypted: Envelope = JSON.parse(stdout);
    assert.deepEqual(Object.keys(encrypted).sort(), ['version', 'chainId', 'track', 'kind', 'caller', 'envelope', 'seal'].sort());
    assert.equal(encrypted.kind, kind);
    assert.equal(encrypted.caller.toLowerCase(), caller.toLowerCase());
    assert.equal(encrypted.track.toLowerCase(), instance.toLowerCase());
    assert.equal(encrypted.envelope.length, 2 + 166 * 2);
    assert.ok(!stdout.toLowerCase().includes(salt.slice(2).toLowerCase()));
    if (kind === 0) assert.ok(!stdout.toLowerCase().includes(signature.slice(2).toLowerCase()));
    const digest = await track.read.admissionJournalDigest([BigInt(kind), caller, sha256(encrypted.envelope)]);
    if (mode === 'prove') assert.equal(encrypted.seal?.length, 2 + 260 * 2);
    else assert.equal(encrypted.seal, null);
    return { envelope: encrypted.envelope, seal: encrypted.seal ?? fixtureSeal(admissionImageId, digest) };
  }

  const signed = await admit(0, 2);
  const single = await mined(track.write.submitEncrypted([[signed.envelope], [signed.seal]], { account: sponsor }));
  assert.equal(parseEventLogs({ abi: trackAbi, logs: single.logs, eventName: 'EncryptedBallot' })[0].args.envelopeHash, sha256(signed.envelope));
  await assert.rejects(track.simulate.voteEncrypted([signed.envelope, signed.seal], { account: voter }));
  t.diagnostic('Publish one sponsored envelope: ' + single.gasUsed + ' gas');
  const fork = await client.snapshot();

  async function finish(count: number, finalChoice: 1 | 2) {
    await mineTo(close + 1n);
    await mined(track.write.pinSnapshot({ account: sponsor }));
    const expected = await client.getBalance({ address: holder, blockNumber: close });
    await mined(client.sendTransaction({ account: holder, to: coordinator, value: 1n }));
    assert.notEqual(await client.getBalance({ address: holder }), expected);
    const election = await exportPrivateElection(local, instance);
    assert.equal(election.inbox.length, count);
    assert.equal(election.holders.length, 1);
    assert.equal(election.holders[0].toLowerCase(), holder.toLowerCase());
    const totals: Totals = finalChoice === 2 ? [expected, 0n, 0n, 0n, expected] : [0n, expected, 0n, 0n, expected];
    if (count > 1) {
      await writeFile(electionFile, JSON.stringify({ ...election, holders: [] }));
      await assert.rejects(prover(['tally', 'execute', rpcUrl, electionFile, secret, output]));
      await writeFile(electionFile, JSON.stringify({ ...election, inbox: election.inbox.slice(0, -1) }));
      await prover(['tally', 'execute', rpcUrl, electionFile, secret, output]);
      const omitted = JSON.parse(await readFile(output, 'utf8'));
      assert.deepEqual(omitted.totals.map(BigInt), [expected, 0n, 0n, 0n, expected]);
      assert.notEqual(sha256(omitted.journal), await track.read.journalDigest([[expected, 0n, 0n, 0n, expected]]));
    }
    await writeFile(electionFile, JSON.stringify(election));
    if (count === 1) {
      const otherKey = join(tmp, 'other-coordinator.key');
      await prover(['keygen', otherKey]);
      await assert.rejects(prover(['tally', 'execute', rpcUrl, electionFile, otherKey, output]));
    }
    const before = performance.now();
    const { stderr } = await prover(['tally', mode, rpcUrl, electionFile, secret, output]);
    measurement('Full private tally of ' + count + ' records', before, stderr);
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.deepEqual(Object.keys(result).sort(), ['imageId', 'journal', 'seal', 'totals']);
    assert.equal(result.journal.length, 2 + 17 * 32 * 2);
    assert.equal(result.imageId, tallyImageId);
    assert.equal(sha256(result.journal), await track.read.journalDigest([totals]));
    assert.deepEqual(result.totals.map(BigInt), totals);
    const seal = mode === 'prove' ? result.seal as Hex : fixtureSeal(tallyImageId, sha256(result.journal));
    if (mode === 'prove') assert.equal(seal.length, 2 + 260 * 2);
    await assert.rejects(track.simulate.submitTallyProof([seal, totals[1], totals[0], totals[2], totals[3], totals[4]], { account: sponsor }));
    const receipt = await mined(track.write.submitTallyProof([seal, ...totals], { account: sponsor }));
    t.diagnostic('Submit ' + count + '-record tally receipt: ' + receipt.gasUsed + ' gas');
    await mined(track.write.finalize({ account: sponsor }));
    assert.equal(await track.read.result(), finalChoice);
  }

  await finish(1, 2);
  await client.revert({ id: fork });
  const batch = await mined(track.write.submitEncrypted([[signed.envelope, signed.envelope], [signed.seal, signed.seal]], { account: sponsor }));
  t.diagnostic('Publish two sponsored envelopes in a batch (same proven record): ' + batch.gasUsed + ' gas');
  const direct = await admit(1, 1);
  await assert.rejects(track.simulate.voteEncrypted([direct.envelope, direct.seal], { account: sponsor }));
  await mineTo(close - 1n);
  const last = await mined(track.write.voteEncrypted([direct.envelope, direct.seal], { account: voter }));
  assert.equal(last.blockNumber, close);
  t.diagnostic('Publish direct encrypted override: ' + last.gasUsed + ' gas');
  await finish(4, 1);
});

test('an empty private veto inbox still requires a tally proof for the complete enrolled ETH electorate', async t => {
  const { secret, electionFile, output, mode, tallyImageId, client, rpcUrl, mined, mineTo, local, holder, sponsor,
    close, instance, track, measurement } = await enrolledElection(t);
  await mineTo(close + 1n);
  await mined(track.write.pinSnapshot({ account: sponsor }));
  await mineTo(close + 3n);
  await assert.rejects(track.simulate.finalize({ account: sponsor }));
  const election = await exportPrivateElection(local, instance);
  assert.equal(election.holders.length, 1);
  assert.deepEqual(election.inbox, []);
  await writeFile(electionFile, JSON.stringify(election));
  const before = performance.now();
  const { stderr } = await prover(['tally', mode, rpcUrl, electionFile, secret, output]);
  measurement('Full private tally of an empty inbox', before, stderr);
  const result = JSON.parse(await readFile(output, 'utf8'));
  const weight = await client.getBalance({ address: holder, blockNumber: close });
  assert.ok(weight > 0n);
  const expected: Totals = [0n, 0n, 0n, weight, weight];
  assert.deepEqual(result.totals.map(BigInt), expected);
  const digest = await track.read.journalDigest([expected]);
  assert.equal(sha256(result.journal), digest);
  assert.equal(result.imageId, tallyImageId);
  if (mode === 'prove') assert.equal(result.seal.length, 2 + 260 * 2);
  const seal: Hex = result.seal ?? fixtureSeal(tallyImageId, digest);
  const accepted = await mined(track.write.submitTallyProof([seal, ...expected], { account: sponsor }));
  await mined(track.write.finalize({ account: sponsor }));
  assert.equal(await track.read.result(), 1);
  t.diagnostic('Submit empty-inbox receipt: ' + accepted.gasUsed + ' gas');
});

test('a private democracy pair matches both public ETH tallies with independent keys, delegates and closing balances', async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [coordinator, sponsor] = await client.getAddresses();
  const holder = '0x1000000000000000000000000000000000000006';
  const tmp = await mkdtemp(join(tmpdir(), 'topic-private-pair-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const [admission, tally] = await Promise.all([prover(['admission', 'image-id']), prover(['tally', 'image-id'])]);
  const admissionImageId = admission.stdout as Hex, tallyImageId = tally.stdout as Hex;
  const delegates = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
  const keys = await Promise.all(['approval', 'veto'].map(async name => {
    const secret = join(tmp, name + '.key');
    return { secret, publicKey: (await prover(['keygen', secret])).stdout as Hex };
  }));
  assert.notEqual(keys[0].publicKey, keys[1].publicKey);
  const weight = await deploy('NativeETHWeight'), verifier = await deploy('PrivateReceiptFixture', [], 'PrivateProposal.t');
  const factory = await deploy('PrivateProposalFactory', [weight, true, verifier, admissionImageId, tallyImageId, coordinator]);
  const publicFactory = getContract({ client, abi: factoryAbi, address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory') });
  const delegationFactory = await deploy('DelegationFactory', [await deploy('Delegation')]);
  const democracies = getContract({ client, address: await deploy('DemocracyFactory', [delegationFactory, factory]), abi: parseAbi([
    'function spawn(address,bytes32,address,(address source,bool specialize,address defaultDelegate),(address source,bool specialize,address defaultDelegate),uint256,uint8,uint256[3],bytes32) returns (address)',
    'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)'
  ]) });
  const manifest = sha256(toHex('private approval and veto'));
  const [approvalPolicy, vetoPolicy] = delegates.map(d => ({ source: zeroAddress, specialize: true, defaultDelegate: d.address }));
  const [delay, duration, tabulation] = [16n, 16n, 6n];
  const spawned = await mined(democracies.write.spawn([zeroAddress, zeroHash, weight, approvalPolicy, vetoPolicy, 0n, 2,
    [delay, duration, tabulation], manifest], { account: coordinator }));
  const democracy = getContract({ client, address: parseEventLogs({ abi: democracies.abi, eventName: 'DemocracySpawned', logs: spawned.logs })[0].args.democracy,
    abi: parseAbi(['function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)', 'function executeProposal(address) returns (bool,bytes)',
      'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
      'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)']) });
  const target = getContract({ client, address: await deploy('TestToken'), abi: parseAbi(['function mint(uint256)', 'function balanceOf(address) view returns(uint256)']) });
  const start = await client.getBlockNumber() + delay + 2n;
  const data = encodeFunctionData({ abi: target.abi, functionName: 'mint', args: [1n] });
  const topic = await democracy.read.topicInfo([zeroHash]);
  const registry = getContract({ client, address: await reader.readContract({ address: factory, abi: parseAbi(['function base() view returns(address)']), functionName: 'base' }),
    abi: parseAbi(['function keyPairScope((address democracy,address proposer,address factory,bytes32 action,uint256 start,uint256 approvalEnd,uint256 vetoEnd,uint256 tabulationDelay,address approveDelegation,address vetoDelegation,uint8 quorum) request) view returns(bytes32)',
      'function provisionKeyPair(bytes32 scope,bytes32 approvalKey,bytes32 vetoKey)']) });
  const scope = await registry.read.keyPairScope([{ democracy: democracy.address, proposer: coordinator, factory,
    action: keccak256(concatHex([zeroHash, target.address, data])), start, approvalEnd: start + duration, vetoEnd: start + duration + delay,
    tabulationDelay: tabulation, approveDelegation: topic.approveDelegation, vetoDelegation: topic.vetoDelegation, quorum: topic.quorum }]);
  await assert.rejects(democracy.simulate.newProposalWithManifest([zeroHash, target.address, data, start, manifest], { account: coordinator }));
  await mined(registry.write.provisionKeyPair([scope, keys[0].publicKey, keys[1].publicKey], { account: coordinator }));
  const proposal = await mined(democracy.write.newProposalWithManifest([zeroHash, target.address, data, start, manifest], { account: coordinator }));
  const [created] = parseEventLogs({ abi: democracy.abi, eventName: 'ProposalCreated', logs: proposal.logs });
  const pair = [];
  for (const [index, address] of [created.args.approval, created.args.veto].entries()) {
    const privateTrack = getContract({ client, address, abi: [...trackAbi, ...rules, ...parseAbi(['function encryptionKey() view returns(bytes32)'])] });
    assert.equal(await privateTrack.read.encryptionKey(), keys[index].publicKey);
    const [graph, begins, close, action] = await Promise.all([privateTrack.read.delegation(), privateTrack.read.blockStart(),
      privateTrack.read.voteBlockEnd(), privateTrack.read.dataHash()]);
    const shadow = await mined(publicFactory.write.createProposal([weight, graph, action, tabulation, begins, close - begins, 2], { account: coordinator }));
    const [{ args: { instance } }] = parseEventLogs({ abi: factoryAbi, eventName: 'InstanceCreated', logs: shadow.logs });
    const publicTrack = getContract({ client, address: instance, abi: parseAbi(['function enroll(address[])', 'function submitBallots(bytes)']) });
    pair.push({ index, privateTrack, publicTrack, begins, close, action, graph });
  }
  assert.notEqual(pair[0].graph, pair[1].graph);
  assert.equal(pair[0].close, pair[1].begins);
  assert.ok(pair[0].close < pair[1].close);
  await mined(client.sendTransaction({ account: coordinator, to: holder, value: 3n }));
  for (const { index, privateTrack, publicTrack, begins, action } of pair) {
    await mineTo(begins);
    if (index === 1) await mined(client.sendTransaction({ account: coordinator, to: holder, value: 2n }));
    const voter = delegates[index], choice = index === 0 ? 2 : 1;
    const enrollment: Address[] = [holder, voter.address];
    await mined(privateTrack.write.enroll([enrollment], { account: sponsor }));
    await mined(publicTrack.write.enroll([enrollment], { account: sponsor }));
    const salt = toHex(randomBytes(32)), config = await privateTrack.read.configDigest();
    const publicSignature = await voter.signTypedData(ballot(client.chain.id, publicTrack.address, choice));
    const signature = await voter.signTypedData(privateCommand(client.chain.id, privateTrack.address, config, choice, salt));
    const { envelope } = JSON.parse((await prover(['admission', 'execute'], { chainId: client.chain.id, track: privateTrack.address,
      action, encryptionKey: keys[index].publicKey, admissionImageId, tallyImageId, kind: 0, account: voter.address, choice, salt, signature })).stdout) as Envelope;
    const digest = await privateTrack.read.admissionJournalDigest([0n, zeroAddress, sha256(envelope)]);
    await mined(privateTrack.write.submitEncrypted([[envelope], [fixtureSeal(admissionImageId, digest)]], { account: sponsor }));
    await mined(publicTrack.write.submitBallots([concatHex([toHex(choice, { size: 1 }), publicSignature])], { account: sponsor }));
  }
  await mineTo(pair[1].close + 1n);
  for (const { index, privateTrack, publicTrack, close } of pair) {
    const voter = delegates[index];
    assert.equal(await reader.getBalance({ address: voter.address, blockNumber: close }), 0n);
    const [election, reference] = await Promise.all([exportPrivateElection(reader, privateTrack.address), exportElection(reader, publicTrack.address)]);
    assert.deepEqual(election.holders, reference.election.holders);
    assert.ok(election.holders.some(address => address.toLowerCase() === voter.address.toLowerCase()));
    const input = join(tmp, index + '.json'), output = join(tmp, index + '.result.json');
    await writeFile(input, JSON.stringify(election));
    await assert.rejects(prover(['tally', 'execute', rpcUrl, input, keys[1 - index].secret, output]));
    await prover(['tally', 'execute', rpcUrl, input, keys[index].secret, output]);
    const result = JSON.parse(await readFile(output, 'utf8'));
    const { approve, reject, conflict, unrepresented, eligibleWeight } = reference.report;
    const totals: Totals = [approve, reject, conflict, unrepresented, eligibleWeight];
    assert.deepEqual(totals, index === 0 ? [3n, 0n, 0n, 0n, 3n] : [0n, 5n, 0n, 0n, 5n]);
    assert.deepEqual(result.totals.map(BigInt), totals);
    await mined(privateTrack.write.pinSnapshot({ account: sponsor }));
    const digest = sha256(result.journal);
    assert.equal(digest, await privateTrack.read.journalDigest([totals]));
    await mined(privateTrack.write.submitTallyProof([fixtureSeal(tallyImageId, digest), ...totals], { account: sponsor }));
  }
  await mineTo(pair[1].close + tabulation + 1n);
  for (const { privateTrack } of pair) await mined(privateTrack.write.finalize({ account: sponsor }));
  await mined(democracy.write.executeProposal([pair[0].privateTrack.address], { account: sponsor }));
  assert.equal(await target.read.balanceOf([democracy.address]), 1n);
});

test('private ERC-20 guest matches the public reference across inherited, overridden, default and cyclic delegations', async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [coordinator, inherited, specialized, cycle, passive, direct, yes, conflict, other] = await client.getAddresses();
  const tmp = await mkdtemp(join(tmpdir(), 'topic-private-erc20-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const secret = join(tmp, 'key'), input = join(tmp, 'election.json'), output = join(tmp, 'journal.json');
  const [a, b, key] = await Promise.all([prover(['admission', 'image-id']), prover(['tally', 'image-id']), prover(['keygen', secret])]);
  const admissionImageId = a.stdout as Hex, tallyImageId = b.stdout as Hex, encryptionKey = key.stdout as Hex;
  const token = getContract({ client, address: await deploy('TestToken'), abi: parseAbi(['function mint(uint256)', 'function transfer(address,uint256) returns(bool)']) });
  const allocations: [Address, bigint][] = [[inherited, 41n], [specialized, 23n], [cycle, 17n], [passive, 9n], [direct, 10n]];
  for (const [account, units] of allocations) await mined(token.write.mint([units], { account }));
  const source = await deploy('ERC20StorageWeight', [token.address, 1n, 0n]);
  const graphAbi = parseAbi(['function delegate(address)', 'function setDefaultDelegate(address)']);
  const parent = getContract({ client, address: await deploy('Delegation'), abi: graphAbi });
  const edges: [Address, Address][] = [[inherited, yes], [yes, inherited], [specialized, yes], [cycle, other], [other, cycle]];
  for (const [account, target] of edges) await mined(parent.write.delegate([target], { account }));
  await mined(parent.write.setDefaultDelegate([yes], { account: coordinator }));
  const sub = getContract({ client, address: await deploy('DelegationFactory', [parent.address]),
    abi: parseAbi(['function createDelegation(address) returns(address)', 'event InstanceCreated(address instance)']) });
  const childCreation = await mined(sub.write.createDelegation([parent.address], { account: coordinator }));
  const [{ args: { instance: graph } }] = parseEventLogs({ abi: sub.abi, eventName: 'InstanceCreated', logs: childCreation.logs });
  await mined(client.writeContract({ account: specialized, address: graph, abi: graphAbi, functionName: 'delegate', args: [conflict] }));

  const verifier = await deploy('PrivateReceiptFixture', [], 'PrivateProposal.t');
  const privateFactory = await deploy('PrivateProposalFactory', [source, false, verifier, admissionImageId, tallyImageId, coordinator]);
  const publicFactory = await deploy('PackedProposalFactory', [source, zeroAddress, zeroHash]);
  const start = await client.getBlockNumber() + 4n, close = start + 12n;
  async function spawn(address: Address) {
    const tx = await mined(client.writeContract({ account: coordinator, address, abi: factoryAbi, functionName: 'createProposal',
      args: [source, graph, zeroHash, 2n, start, 12n, 2] }));
    return parseEventLogs({ abi: factoryAbi, eventName: 'InstanceCreated', logs: tx.logs })[0].args.instance;
  }
  const privateTrack = getContract({ client, address: await spawn(privateFactory), abi: trackAbi });
  const publicTrack = getContract({ client, address: await spawn(publicFactory), abi: parseAbi(['function submitBallots(bytes)', 'function voteDirect(uint8)']) });
  await mined(privateTrack.write.setEncryptionKey([encryptionKey], { account: coordinator }));
  await mineTo(start);
  const chainId = await client.getChainId(), cfg = await privateTrack.read.configDigest();
  const signedCommands: [Address, 1 | 2][] = [[yes, 2], [conflict, 1], [conflict, 2], [direct, 2]];
  const bodies: Hex[] = [], seals: Hex[] = [], records: Hex[] = [];
  async function admitted(account: Address, choice: 1 | 2, kind: 0 | 1) {
    const salt = toHex(randomBytes(32)), caller = kind ? account : zeroAddress;
    const signature = kind ? '0x' : await client.signTypedData({ account, ...privateCommand(chainId, privateTrack.address, cfg, choice, salt) });
    const witness = { chainId, track: privateTrack.address, action: zeroHash, encryptionKey, admissionImageId, tallyImageId, kind, account, choice, salt, signature };
    const { envelope } = JSON.parse((await prover(['admission', 'execute'], witness)).stdout) as Envelope;
    const digest = await privateTrack.read.admissionJournalDigest([BigInt(kind), caller, sha256(envelope)]);
    return { envelope, seal: encodeAbiParameters(parseAbiParameters('bytes32,bytes32'), [admissionImageId, digest]) };
  }
  for (const [account, choice] of signedCommands) {
    const command = await admitted(account, choice, 0);
    bodies.push(command.envelope); seals.push(command.seal);
    const signature = await client.signTypedData({ account, ...ballot(chainId, publicTrack.address, choice) });
    records.push(concatHex([toHex(choice, { size: 1 }), signature]));
  }
  await mined(publicTrack.write.submitBallots([concatHex([...records, records[0]])], { account: coordinator }));
  await mined(privateTrack.write.submitEncrypted([[...bodies, bodies[0]], [...seals, seals[0]]], { account: coordinator }));
  const override = await admitted(direct, 1, 1);
  await mined(privateTrack.write.voteEncrypted([override.envelope, override.seal], { account: direct }));
  await mined(publicTrack.write.voteDirect([1], { account: direct }));
  await mineTo(close + 1n);
  await mined(privateTrack.write.pinSnapshot({ account: coordinator }));
  await mined(token.write.transfer([cycle, 40n], { account: inherited }));
  const [privateElection, publicElection] = await Promise.all([exportPrivateElection(reader, privateTrack.address), exportElection(reader, publicTrack.address)]);
  await writeFile(input, JSON.stringify(privateElection));
  await prover(['tally', 'execute', rpcUrl, input, secret, output]);
  const result = JSON.parse(await readFile(output, 'utf8'));
  const { approve, reject, conflict: contested, unrepresented, eligibleWeight } = publicElection.report;
  const expected: Totals = [approve, reject, contested, unrepresented, eligibleWeight];
  assert.deepEqual(expected, [50n, 10n, 23n, 17n, 100n]);
  assert.deepEqual(result.totals.map(BigInt), expected);
  assert.equal(sha256(result.journal), await privateTrack.read.journalDigest([expected]));
  assert.equal(result.seal, null);
  const fixtureSeal = encodeAbiParameters(parseAbiParameters('bytes32,bytes32'), [tallyImageId, sha256(result.journal)]);
  await assert.rejects(privateTrack.simulate.submitTallyProof([fixtureSeal, ...expected], { account: coordinator }));
  await proveERC20Weight(reader, call => mined(client.writeContract({ ...call, account: coordinator })), source, close);
  await mined(privateTrack.write.submitTallyProof([fixtureSeal, ...expected], { account: coordinator }));
  await mined(privateTrack.write.finalize({ account: coordinator }));
  assert.equal(await privateTrack.read.result(), 2);
});
