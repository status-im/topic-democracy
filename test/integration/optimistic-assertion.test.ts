import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createPublicClient, getAddress, getContract, http, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import { checkOptimisticTally } from '../../scripts/check-optimistic-tally.ts';
import { startProofChain } from './proofChain.ts';

test('an independent observer detects a false claim before the cutoff and observes its correction by recount', async t => {
  // Keep the closing state queryable through the full 7,200-block recovery window.
  const { rpcUrl, client, deploy, mined, mineTo } = await startProofChain(t, { maxPersistedStates: 8200 });
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [sender, holder, delegate, watcher, abstainer] = await client.getAddresses();
  const tokenFactory = await deploy('MiniMeTokenFactory', [], 'MiniMeToken');
  const source = getContract({ client, address: await deploy('MiniMeToken', [tokenFactory, zeroAddress, 0n, 'Votes', 0, 'V', true]),
    abi: parseAbi(['function generateTokens(address,uint256) returns(bool)']) });
  await mined(source.write.generateTokens([holder, 40n], { account: sender }));
  await mined(source.write.generateTokens([abstainer, 60n], { account: sender, gas: 250_000n }));
  const graph = getContract({ client, address: await deploy('Delegation'), abi: parseAbi(['function delegate(address)']) });
  await mined(graph.write.delegate([delegate], { account: holder }));
  await mined(graph.write.delegate([delegate], { account: abstainer }));
  const verifier = getContract({ client, address: await deploy('JournalFixture', [], 'PackedProposal.t'), abi: parseAbi(['function IMAGE() view returns(bytes32)']) });
  const factory = getContract({ client, address: await deploy('OptimisticProposalFactory',
    [source.address, false, verifier.address, await verifier.read.IMAGE(), zeroAddress, 8n, 4n, 10n, 7n, sender]),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)', 'event InstanceCreated(address instance)']) });
  const start = await client.getBlockNumber() + 1n;
  const deployment = await mined(factory.write.createProposal([source.address, graph.address, zeroHash, 2n, start, 4n, 1], { account: sender }));
  const [{ args: { instance } }] = parseEventLogs({ logs: deployment.logs, abi: factory.abi, eventName: 'InstanceCreated' });
  const track = getContract({ client, address: instance, abi: parseAbi(['function voteDirect(uint8)', 'function assertTally(uint256[6],string,address) payable',
    'function results(uint8) view returns(uint256)',
    'function challengeTally(bytes32,address) payable', 'function countHolders(address[])', 'function resolveRecount()', 'function finalize()', 'function result() view returns(uint8)']) });
  await mined(track.write.voteDirect([2], { account: delegate }));
  await mined(track.write.voteDirect([4], { account: abstainer }));
  await mineTo(start + 5n);
  const beforeClaim = await checkOptimisticTally(reader, instance);
  assert.equal(beforeClaim.phase, 'Awaiting tally');
  assert.deepEqual(beforeClaim.policy, {
    collateral: zeroAddress, assertionBond: 8n, challengeBond: 4n, treasury: getAddress(sender),
    reviewBlocks: 10n, responseBlocks: 7n, recoveryBlock: start + 4n + 2n + 7201n
  });
  assert.equal(beforeClaim.matches, null);
  assert.equal(beforeClaim.expected.approve, 40n);
  assert.equal(beforeClaim.expected.blank, 60n);
  // Misreporting blank as unrepresented changes the absolute majority even with identical approve and reject totals.
  await mined(track.write.assertTally([[40n, 0n, 0n, 0n, 60n, 100n], 'canonical-inbox', sender], { account: sender, value: 8n }));
  const wrong = await checkOptimisticTally(reader, instance);
  assert.equal(wrong.matches, false);
  assert.equal(wrong.claimed?.blank, 0n);
  assert.equal(wrong.claimed?.unrepresented, 60n);
  assert.equal(wrong.canChallengeNextBlock, true);
  assert.ok(wrong.claimId);
  const cli = fileURLToPath(new URL('../../scripts/check-optimistic-tally.ts', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, rpcUrl, instance]), (error: {code: number; stdout: string}) => {
    const result = JSON.parse(error.stdout);
    return error.code === 2 && result.claimId === wrong.claimId && result.matches === false && result.expected.approve === '40'
      && result.expected.blank === '60' && result.claimed.blank === '0'
      && result.phase === 'Assertion under review' && result.storedPhase === 1 && result.policy.challengeBond === '4';
  });
  await mineTo(wrong.reviewEnd - 1n);
  assert.equal((await checkOptimisticTally(reader, instance)).canChallengeNextBlock, true);
  const lastChance = await client.snapshot();
  await t.test('a pending assertion stops accepting challenges, then expires at recovery without a phase transaction', async () => {
    const recovery = wrong.policy.recoveryBlock;
    for (const block of [wrong.reviewEnd, wrong.reviewEnd + 1n, recovery - 1n, recovery]) {
      await mineTo(block);
      const result = await checkOptimisticTally(reader, instance);
      assert.equal(result.block, block);
      assert.equal(result.storedPhase, 1);
      assert.equal(result.phase, block < recovery ? 'Review closed · awaiting finalization' : 'Assertion expired · proof or recount required');
      assert.equal(result.canChallengeNextBlock, false);
    }
  });
  await client.revert({ id: lastChance });
  await mined(track.write.challengeTally([wrong.claimId, watcher], { account: watcher, value: 4n }));
  const challenged = await client.snapshot();
  await t.test('a dispute allows evidence through the response deadline and expires the next block', async () => {
    const responseEnd = wrong.reviewEnd + wrong.policy.responseBlocks;
    await mineTo(responseEnd);
    const last = await checkOptimisticTally(reader, instance);
    assert.equal(last.phase, 'Assertion challenged');
    assert.equal(last.responseEnd, responseEnd);
    await mineTo(responseEnd + 1n);
    const expired = await checkOptimisticTally(reader, instance);
    assert.equal(expired.storedPhase, 2);
    assert.equal(expired.phase, 'Assertion expired · proof or recount required');
    assert.equal(expired.canChallengeNextBlock, false);
  });
  await client.revert({ id: challenged });
  await mined(track.write.countHolders([[holder, abstainer]], { account: watcher }));
  await mined(track.write.resolveRecount({ account: watcher }));
  await mined(track.write.finalize({ account: watcher }));
  assert.equal(await track.read.result(), 2);
  assert.equal(await track.read.results([4]), 60n);
  const corrected = await checkOptimisticTally(reader, instance);
  assert.equal(corrected.phase, 'On-chain recount accepted');
  assert.equal(corrected.matches, false); // Retain the original claim for audit.
  assert.equal(corrected.canChallengeNextBlock, false);
});
