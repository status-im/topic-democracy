import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  createTestClient, encodeFunctionData, getContract, hashTypedData, http, keccak256,
  parseAbi, parseEventLogs, publicActions, stringToHex, toFunctionSelector, walletActions, zeroAddress, zeroHash
} from 'viem';
import type { Address, Hash, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { deployLocal, publishDeployment } from '../../scripts/deploy-local.ts';
import { ballot, ballotTree, hashPair, voteLeaf } from '../../utils/signedVote.ts';

const democracyAbi = parseAbi([
  'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
  'function executeProposal(address) returns (bool,bytes)',
  'function addTopicWithManifest(bytes32,address,bytes32,uint256,uint8,uint256[3],address[],bytes4[],bytes32)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)',
  'event ProposalSettled(address indexed approval,uint8 outcome)',
  'function isTopicAllowed(bytes32,address,bytes) view returns (bool)'
]);
const tokenAbi = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function controller() view returns (address)'
]);
const proposalAbi = parseAbi([
  'event VoteSignatures(uint256 position,bytes32 merkleTree)',
  'function voteBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)',
  'function getVoteHash(uint8) view returns (bytes32)',
  'function results(uint8) view returns (uint256)',
  'function checkSignedVote(uint8,uint256,bytes32[],bytes) view returns (address)',
  'function voteDirect(uint8)', 'function tabulateDirect(address)',
  'function voteSigned(bytes32)', 'function tabulateSigned(uint8,uint256,bytes32[],bytes)',
  'function finalize()', 'function isApproved() view returns (bool)'
]);
const factoryAbi = parseAbi([
  'function spawn(address parent,bytes32 parentTopic,address token,(address source,bool specialize,address defaultDelegate) approval,(address source,bool specialize,address defaultDelegate) veto,uint256 stake,uint8 quorum,uint256[3] periods,bytes32 manifestHash) returns (address)',
  'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)'
]);
const manifestHash = '0x66444334cfc47d81840f88c1e690564d3c130e9237482a58d7631124e9b9a815';

test('an odd-sized ballot batch produces a proof for every distinct leaf', () => {
  const leaves = ['three', 'one', 'two'].map(value => keccak256(stringToHex(value)));
  const uppercaseLeaf: Hex = `0x${leaves[0].slice(2).toUpperCase()}`;
  const tree = ballotTree([...leaves, leaves[0], uppercaseLeaf]);
  assert.equal(tree.root, ballotTree(leaves.toReversed()).root);
  for (const leaf of leaves) assert.equal(tree.proof(leaf).reduce(hashPair, leaf), tree.root);
  assert.deepEqual(tree.proof(uppercaseLeaf), tree.proof(leaves[0]));
  assert.throws(() => tree.proof(zeroHash), /Ballot absent from tree/);
  assert.deepEqual(ballotTree([leaves[0]]).proof(leaves[0]), []);
});

test('ballot inputs must have their exact hexadecimal widths before hashing', () => {
  const voter: Address = `0x${'a'.repeat(40)}`;
  const data = ballot(foundry.id, voter, 2);
  const signature: Hex = `0x${'1'.repeat(130)}`;
  const leaf: Hex = `0x${'0'.repeat(62)}12`;
  const sibling: Hex = `0x0${'f'.repeat(63)}`;
  // Omitting the leading zero would make ABI encoding pad the sibling after hashing.
  const short: Hex = `0x${sibling.slice(3)}`;
  assert.equal(ballotTree([leaf, sibling]).root, hashPair(leaf, sibling));
  for (const invalid of [short, `${short}g`, `${sibling}00`] as const) {
    assert.throws(() => ballotTree([leaf, invalid]), /32-byte/);
    assert.throws(() => hashPair(invalid, leaf), /32-byte/);
    assert.throws(() => hashPair(leaf, invalid), /32-byte/);
  }
  assert.throws(() => voteLeaf(data, voter, `0x${signature.slice(3)}`), /65-byte/);
  assert.throws(() => voteLeaf(data, voter, `0xg${signature.slice(3)}`), /65-byte/);
  assert.throws(() => voteLeaf(data, `0x${voter.slice(3)}`, signature), /20-byte/);
  assert.throws(() => voteLeaf(data, `0xg${voter.slice(3)}`, signature), /20-byte/);
});

async function startAnvil(t: TestContext, accountIndex = 0) {
  const node = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--hardfork', 'cancun', '--chain-id', '31337',
    '--derivation-path', `m/44'/60'/${accountIndex}'/0/`],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const exited = once(node, 'close');
  const stop = () => node.kill('SIGKILL');
  t.signal.addEventListener('abort', stop, { once: true });
  t.after(async () => {
    t.signal.removeEventListener('abort', stop);
    stop();
    await exited;
  });
  const lines = createInterface({ input: node.stdout });
  for await (const line of lines) {
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
    if (port) {
      lines.close();
      node.stdout.resume();
      return `http://127.0.0.1:${port}`;
    }
  }
  throw new Error('Anvil exited before its RPC endpoint was ready');
}

test('invalid manifest destinations stop deployment before broadcasting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-invalid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'deployments');
  await writeFile(file, 'unchanged');
  let runs = 0;
  const deploy = async () => ++runs;
  await assert.rejects(publishDeployment(join(file, '31337.json'), deploy));
  await assert.rejects(publishDeployment(dir, deploy), /Expected a manifest file/);
  assert.equal(runs, 0);
  assert.equal(await readFile(file, 'utf8'), 'unchanged');
});

test('a failed publication preserves receipts and reports their location', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'deployment.json');
  let receipts = '';
  await assert.rejects(publishDeployment(path, async runDir => {
    t.after(() => rm(runDir, { recursive: true, force: true }));
    receipts = join(runDir, 'broadcast');
    await mkdir(receipts);
    await writeFile(join(receipts, 'run-latest.json'), '{}');
    // The destination becomes unavailable after the run has already finished.
    await mkdir(path);
    return { chainId: 31337 };
  }), (error: Error) => error.message.includes(receipts) && error.cause instanceof Error);
  assert.equal(await readFile(join(receipts, 'run-latest.json'), 'utf8'), '{}');
  assert.deepEqual(await readdir(dir), ['deployment.json']);
});

test('a cancelled deployment never starts Forge', async () => {
  await assert.rejects(deployLocal('http://127.0.0.1:0', 'unused.json', AbortSignal.abort()), { name: 'AbortError' });
});

test('concurrent local deployments publish a complete manifest', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'deployment.json');
  const urls = await Promise.all([startAnvil(t), startAnvil(t, 1)]);
  const runs = await Promise.allSettled(urls.map(url => deployLocal(url, path, t.signal)));
  const manifests = runs.map(run => {
    if (run.status === 'rejected') throw run.reason;
    return run.value;
  });
  assert.notEqual(manifests[0].addresses.Democracy, manifests[1].addresses.Democracy);
  const published = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(published, manifests.find(manifest => manifest.addresses.Democracy === published.addresses.Democracy));
  assert.deepEqual(await readdir(dir), ['deployment.json']);
});

test('a signed child-topic proposal executes after an empty veto, and a passing veto blocks it', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-integration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rpcUrl = await startAnvil(t);
  const path = join(dir, 'deployment.json');
  const manifest = await deployLocal(rpcUrl, path, t.signal);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), manifest);
  const { addresses } = manifest;
  const client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl), cacheTime: 0 })
    .extend(publicActions).extend(walletActions);
  const accounts = await client.getAddresses();
  const account = accounts[0];
  const spender = accounts[6];
  const second = accounts[1];
  const origin = getContract({ address: addresses.Democracy, abi: democracyAbi, client });
  const factory = getContract({ address: addresses.DemocracyFactory, abi: factoryAbi, client });
  const token = getContract({ address: addresses.MiniMeToken, abi: tokenAbi, client });
  const status = getContract({ address: addresses.TestStatusNetwork, abi: parseAbi([
    'function mint(uint256)', 'function open() view returns (bool)'
  ]), client });
  assert.equal(await token.read.controller(), addresses.TestStatusNetwork);
  assert.equal(await status.read.open(), true);

  async function mined(tx: Promise<Hash>) {
    const receipt = await client.waitForTransactionReceipt({ hash: await tx });
    assert.equal(receipt.status, 'success', `Transaction ${receipt.transactionHash} used ${receipt.gasUsed} gas`);
    return receipt;
  }
  async function advanceTo(block: bigint) {
    const current = await client.getBlockNumber();
    if (block > current) await client.mine({ blocks: Number(block - current) });
  }
  // Each mined mint appends a checkpoint even if estimation at the tip can reuse one.
  const weights = [100n, 50n, 30n, 15n, 5n, 1n];
  for (const [index, weight] of weights.entries()) {
    await mined(status.write.mint([weight], { account: accounts[index], gas: 300_000n }));
  }
  const parent = await origin.read.topicInfo([zeroHash]);
  const launch = await mined(factory.write.spawn([origin.address, zeroHash, token.address,
    {source: parent.approveDelegation, specialize: false, defaultDelegate: zeroAddress},
    {source: parent.vetoDelegation, specialize: true, defaultDelegate: account},
    0n, 2, [3n, 7n, 12n], manifestHash], { account: second }));
  const [event] = parseEventLogs({ abi: factoryAbi, logs: launch.logs });
  assert.equal(event.args.parent, origin.address);
  assert.equal(event.args.manifestHash, manifestHash);
  const democracy = getContract({ address: event.args.democracy, abi: democracyAbi, client });
  const rootInfo = await democracy.read.topicInfo([zeroHash]);
  assert.equal(rootInfo.approveDelegation, parent.approveDelegation);
  assert.notEqual(rootInfo.vetoDelegation, parent.vetoDelegation);

  async function propose(topic: Hex, destination: Address, data: Hex) {
    const start = await client.getBlockNumber() + 5n;
    const tx = await mined(democracy.write.newProposalWithManifest([topic, destination, data, start, manifestHash], { account }));
    const [created] = parseEventLogs({ logs: tx.logs, abi: democracyAbi, eventName: 'ProposalCreated' });
    assert.equal(created.address.toLowerCase(), democracy.address.toLowerCase());
    assert.equal(created.args.manifestHash, manifestHash);
    const approval = getContract({ address: created.args.approval, abi: proposalAbi, client });
    const veto = getContract({ address: created.args.veto, abi: proposalAbi, client });
    await advanceTo(start);
    return { approval, veto };
  }
  type Pair = Awaited<ReturnType<typeof propose>>;
  async function finish({ approval, veto }: Pair, passVeto: boolean) {
    if (passVeto) {
      await advanceTo(await veto.read.voteBlockEnd() + 1n);
      await mined(veto.write.tabulateDirect([account], { account }));
    }
    const [approvalEnd, vetoEnd] = await Promise.all([approval.read.tabulationBlockEnd(), veto.read.tabulationBlockEnd()]);
    await advanceTo((approvalEnd > vetoEnd ? approvalEnd : vetoEnd) + 1n);
    await mined(approval.write.finalize({ account }));
    await mined(veto.write.finalize({ account }));
    assert.equal(await approval.read.isApproved(), true);
    assert.equal(await veto.read.isApproved(), passVeto);
    const { result } = await democracy.simulate.executeProposal([approval.address], { account });
    assert.equal(result[0], !passVeto);
    const settlement = await mined(democracy.write.executeProposal([approval.address], { account }));
    const [event] = parseEventLogs({ abi: democracyAbi, logs: settlement.logs, eventName: 'ProposalSettled' });
    assert.equal(event.args.approval, approval.address);
    assert.equal(event.args.outcome, passVeto ? 2 : 0);
    assert.equal(await approval.read.isApproved(), true);
  }

  const topic = keccak256(stringToHex('payments'));
  const add = encodeFunctionData({ abi: democracyAbi, functionName: 'addTopicWithManifest',
    args: [topic, addresses.ProposalFactory, zeroHash, 0n, 2, [3n, 7n, 12n],
      [token.address], [toFunctionSelector('approve(address,uint256)')], manifestHash] });
  const root = await propose(zeroHash, democracy.address, add);
  await mined(root.approval.write.voteDirect([2], { account }));
  await advanceTo(await root.approval.read.voteBlockEnd() + 1n);
  await mined(root.approval.write.tabulateDirect([account], { account }));
  await finish(root, false);

  const approve = encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [spender, 42n] });
  assert.equal(await democracy.read.isTopicAllowed([topic, token.address, approve]), true);
  // Veto the first action so both proposals start with the same zero allowance.
  for (const { count, weight, passVeto } of [
    { count: 5, weight: 200n, passVeto: true },
    { count: 6, weight: 201n, passVeto: false }
  ]) {
    assert.equal(await token.read.allowance([democracy.address, spender]), 0n);
    const child = await propose(topic, token.address, approve);
    const { approval, veto } = child;
    const data = ballot(foundry.id, approval.address, 2);
    assert.equal(await approval.read.getVoteHash([2]), hashTypedData(data));
    const votes = await Promise.all(accounts.slice(0, count).map(async signer => {
      const signature = await client.signTypedData({ account: signer, ...data });
      return { signer, signature, leaf: voteLeaf(data, signer, signature) };
    }));
    const tree = ballotTree(votes.map(vote => vote.leaf));
    async function commit(root: Hash) {
      const receipt = await mined(approval.write.voteSigned([root], { account }));
      const [event] = parseEventLogs({ logs: receipt.logs, abi: proposalAbi, eventName: 'VoteSignatures' });
      assert.equal(event.args.merkleTree, root);
      return event.args.position;
    }
    const batch = await commit(tree.root);
    // The sixth signer rejects in a separate batch during the first round.
    const opponent = accounts[5];
    const reject = ballot(foundry.id, approval.address, 1);
    const rejection = count === 5 ? await client.signTypedData({ account: opponent, ...reject }) : null;
    const otherBatch = rejection ? await commit(voteLeaf(reject, opponent, rejection)) : null;
    const end = await approval.read.voteBlockEnd();
    await advanceTo(end);
    if (passVeto) await mined(veto.write.voteDirect([2], { account }));
    await advanceTo(end + 1n);
    for (const vote of votes) {
      const args = [2, batch, tree.proof(vote.leaf), vote.signature] as const;
      assert.equal(await approval.read.checkSignedVote(args), vote.signer);
      await mined(approval.write.tabulateSigned(args, { account, gas: 400_000n }));
    }
    if (rejection && otherBatch !== null) {
      assert.notEqual(otherBatch, batch);
      const args = [1, otherBatch, [], rejection] as const;
      assert.equal(await approval.read.checkSignedVote(args), opponent);
      await mined(approval.write.tabulateSigned(args, { account, gas: 400_000n }));
    }
    assert.equal(await approval.read.results([1]), rejection ? 1n : 0n);
    assert.equal(await approval.read.results([2]), weight);
    await finish(child, passVeto);
    assert.equal(await token.read.allowance([democracy.address, spender]), passVeto ? 0n : 42n);
  }
  assert.equal(await token.read.allowance([origin.address, spender]), 0n);
});
