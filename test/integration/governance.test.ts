import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  createTestClient, encodeFunctionData, getContract, hashTypedData, http, keccak256,
  parseAbi, parseEventLogs, publicActions, stringToHex, toFunctionSelector, walletActions, zeroHash
} from 'viem';
import type { Address, Hash, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { deployLocal } from '../../scripts/deploy-local.ts';
import { ballot, ballotTree, hashPair, voteLeaf } from '../../utils/signedVote.ts';

const democracyAbi = parseAbi([
  'function newProposal(bytes32,address,bytes,uint256)',
  'function executeProposal(address) returns (bool,bytes)',
  'function addTopic(bytes32,address,bytes32,uint256,uint8,uint256,uint256,uint256,address[],bytes4[])',
  'function isTopicAllowed(bytes32,address,bytes) view returns (bool)'
]);
const tokenAbi = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function controller() view returns (address)'
]);
const proposalAbi = parseAbi([
  'function voteBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)',
  'function getVoteHash(uint8) view returns (bytes32)',
  'function checkSignedVote(uint8,uint256,bytes32[],bytes) view returns (address)',
  'function voteDirect(uint8)', 'function tabulateDirect(address)',
  'function voteSigned(bytes32)', 'function tabulateSigned(uint8,uint256,bytes32[],bytes)',
  'function finalize()', 'function isApproved() view returns (bool)'
]);
const factoryEvents = parseAbi(['event InstanceCreated(address instance)']);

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

async function startAnvil(t: TestContext, accountIndex = 0) {
  const node = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--hardfork', 'cancun', '--chain-id', '31337',
    '--derivation-path', `m/44'/60'/${accountIndex}'/0/`],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const exited = once(node, 'close');
  t.after(async () => { node.kill(); await exited; });
  const lines = createInterface({ input: node.stdout });
  for await (const line of lines) {
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
    if (port) return `http://127.0.0.1:${port}`;
  }
  throw new Error('Anvil exited before its RPC endpoint was ready');
}

test('concurrent local deployments publish a complete manifest', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'deployment.json');
  const urls = await Promise.all([startAnvil(t), startAnvil(t, 1)]);
  const runs = await Promise.allSettled(urls.map(url => deployLocal(url, path)));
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
  const manifest = await deployLocal(rpcUrl, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), manifest);
  const { addresses } = manifest;
  const client = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl), cacheTime: 0 })
    .extend(publicActions).extend(walletActions);
  const [account, second, spender] = await client.getAddresses();
  const democracy = getContract({ address: addresses.Democracy, abi: democracyAbi, client });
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
  await mined(status.write.mint([100n], { account, gas: 300_000n }));
  await mined(status.write.mint([50n], { account: second, gas: 300_000n }));

  async function propose(topic: Hex, destination: Address, data: Hex) {
    const start = await client.getBlockNumber() + 5n;
    const tx = await mined(democracy.write.newProposal([topic, destination, data, start], { account }));
    const created = parseEventLogs({ logs: tx.logs, abi: factoryEvents })
      .filter(event => event.address.toLowerCase() === addresses.ProposalFactory.toLowerCase());
    assert.equal(created.length, 2);
    const [approval, veto] = created.map(event => getContract({ address: event.args.instance, abi: proposalAbi, client }));
    await advanceTo(start);
    return { approval, veto };
  }
  type Pair = Awaited<ReturnType<typeof propose>>;
  async function finish({ approval, veto }: Pair, passVeto: boolean) {
    if (passVeto) {
      await advanceTo(await approval.read.voteBlockEnd());
      await mined(veto.write.voteDirect([2], { account }));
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
    await mined(democracy.write.executeProposal([approval.address], { account }));
    assert.equal(await approval.read.isApproved(), true);
  }

  const topic = keccak256(stringToHex('payments'));
  const add = encodeFunctionData({ abi: democracyAbi, functionName: 'addTopic',
    args: [topic, addresses.ProposalFactory, zeroHash, 0n, 2, 3n, 7n, 12n,
      [token.address], [toFunctionSelector('approve(address,uint256)')]] });
  const root = await propose(zeroHash, democracy.address, add);
  await mined(root.approval.write.voteDirect([2], { account }));
  await advanceTo(await root.approval.read.voteBlockEnd() + 1n);
  await mined(root.approval.write.tabulateDirect([account], { account }));
  await finish(root, false);

  const approve = (amount: bigint) => encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [spender, amount] });
  assert.equal(await democracy.read.isTopicAllowed([topic, token.address, approve(42n)]), true);
  const child = await propose(topic, token.address, approve(42n));
  const data = ballot(foundry.id, child.approval.address, 2);
  assert.equal(await child.approval.read.getVoteHash([2]), hashTypedData(data));
  const votes = await Promise.all([account, second].map(async signer => {
    const signature = await client.signTypedData({ account: signer, ...data });
    return { signer, signature, leaf: voteLeaf(data, signer, signature) };
  }));
  const tree = ballotTree(votes.map(vote => vote.leaf));
  await mined(child.approval.write.voteSigned([tree.root], { account }));
  await advanceTo(await child.approval.read.voteBlockEnd() + 1n);
  for (const vote of votes) {
    const args = [2, 0n, tree.proof(vote.leaf), vote.signature] as const;
    assert.equal(await child.approval.read.checkSignedVote(args), vote.signer);
    await mined(child.approval.write.tabulateSigned(args, { account, gas: 400_000n }));
  }
  await finish(child, false);
  assert.equal(await token.read.allowance([democracy.address, spender]), 42n);

  const blocked = await propose(topic, token.address, approve(99n));
  await mined(blocked.approval.write.voteDirect([2], { account }));
  await advanceTo(await blocked.approval.read.voteBlockEnd() + 1n);
  await mined(blocked.approval.write.tabulateDirect([account], { account }));
  await finish(blocked, true);
  assert.equal(await token.read.allowance([democracy.address, spender]), 42n);
});
