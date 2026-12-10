import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createPublicClient, getContract, http, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import { checkOptimisticTally } from '../../scripts/check-optimistic-tally.ts';
import { startProofChain } from './proofChain.ts';

test('an independent observer detects a false claim before the cutoff and observes its correction by recount', async t => {
  const { rpcUrl, client, deploy, mined, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [sender, holder, delegate, watcher] = await client.getAddresses();
  const tokenFactory = await deploy('MiniMeTokenFactory', [], 'MiniMeToken');
  const source = getContract({ client, address: await deploy('MiniMeToken', [tokenFactory, zeroAddress, 0n, 'Votes', 0, 'V', true]),
    abi: parseAbi(['function generateTokens(address,uint256) returns(bool)']) });
  await mined(source.write.generateTokens([holder, 40n], { account: sender }));
  const graph = getContract({ client, address: await deploy('Delegation'), abi: parseAbi(['function delegate(address)']) });
  await mined(graph.write.delegate([delegate], { account: holder }));
  const verifier = getContract({ client, address: await deploy('JournalFixture', [], 'PackedProposal.t'), abi: parseAbi(['function IMAGE() view returns(bytes32)']) });
  const factory = getContract({ client, address: await deploy('OptimisticProposalFactory',
    [source.address, false, verifier.address, await verifier.read.IMAGE(), zeroAddress, 8n, 4n, 10n, 10n, sender]),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)', 'event InstanceCreated(address instance)']) });
  const start = await client.getBlockNumber() + 1n;
  const deployment = await mined(factory.write.createProposal([source.address, graph.address, zeroHash, 2n, start, 4n, 2], { account: sender }));
  const [{ args: { instance } }] = parseEventLogs({ logs: deployment.logs, abi: factory.abi, eventName: 'InstanceCreated' });
  const track = getContract({ client, address: instance, abi: parseAbi(['function voteDirect(uint8)', 'function assertTally(uint256[5],string,address) payable',
    'function challengeTally(bytes32,address) payable', 'function countHolders(address[])', 'function resolveRecount()', 'function finalize()', 'function result() view returns(uint8)']) });
  await mined(track.write.voteDirect([2], { account: delegate }));
  await mineTo(start + 5n);
  const beforeClaim = await checkOptimisticTally(reader, instance);
  assert.equal(beforeClaim.matches, null);
  assert.equal(beforeClaim.expected.approve, 40n);
  await mined(track.write.assertTally([[0n, 40n, 0n, 0n, 40n], 'canonical-inbox', sender], { account: sender, value: 8n }));
  const wrong = await checkOptimisticTally(reader, instance);
  assert.equal(wrong.matches, false);
  assert.equal(wrong.canChallengeNextBlock, true);
  assert.ok(wrong.claimId);
  const cli = fileURLToPath(new URL('../../scripts/check-optimistic-tally.ts', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, rpcUrl, instance]), (error: {code: number; stdout: string}) => {
    const result = JSON.parse(error.stdout);
    return error.code === 2 && result.claimId === wrong.claimId && result.matches === false && result.expected.approve === '40';
  });
  await mined(track.write.challengeTally([wrong.claimId, watcher], { account: watcher, value: 4n }));
  await mined(track.write.countHolders([[holder]], { account: watcher }));
  await mined(track.write.resolveRecount({ account: watcher }));
  await mined(track.write.finalize({ account: watcher }));
  assert.equal(await track.read.result(), 2);
  const corrected = await checkOptimisticTally(reader, instance);
  assert.equal(corrected.phase, 'On-chain recount accepted');
  assert.equal(corrected.matches, false); // Retain the original claim for audit.
  assert.equal(corrected.canChallengeNextBlock, false);
});
