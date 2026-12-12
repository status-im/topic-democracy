import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, getContract, http, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import { factory, governance, track } from '../../app/actions-ui/contracts.ts';
import { optimisticAbi } from '../../app/actions-ui/optimistic.ts';
import { checkOptimisticTally } from '../../scripts/check-optimistic-tally.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from './proofChain.ts';

const ballotAbi = [...track, ...optimisticAbi, ...parseAbi([
  'function enroll(address[])', 'function countHolders(address[])', 'function journalDigest(uint256[5]) view returns(bytes32)'
])] as const;

for (const enrolled of [false, true]) test(`quorum exceptions agree across ${enrolled ? 'enrolled' : 'whole-supply'} recount, journal and optimistic check`, async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [sender, reserve, holder, other] = await client.getAddresses();
  const token = getContract({ client, address: await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Votes', 0, 'V', true]),
    abi: parseAbi(['function generateTokens(address,uint256)', 'function transfer(address,uint256)']) });
  for (const [owner, amount] of [[reserve, 900n], [holder, 61n], [other, 39n]] as const) {
    // Each mint writes a fresh checkpoint even if Anvil estimates against the previous block.
    await mined(token.write.generateTokens([owner, amount], { account: sender, gas: 250_000n }));
  }
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const manifest = keccak256('0x03');
  const proposals = await deploy('OptimisticProposalFactory', [token.address, enrolled, verifier, manifest, zeroAddress, 8n, 4n, 10n, 7n, sender]);
  const delegations = await deploy('DelegationFactory', [await deploy('Delegation')]);
  const democracies = getContract({ client, abi: factory, address: await deploy('DemocracyFactory', [delegations, proposals]) });
  const trust = { source: zeroAddress, specialize: true, defaultDelegate: reserve };
  const launch = await mined(democracies.write.spawnWithPolicy([zeroAddress, zeroHash, token.address, trust, trust, 0n, 0, [2n, 5n, 3n],
    manifest, { bondAsset: zeroAddress, proposalFactory: proposals, quorumExceptions: [reserve] }], { account: sender }));
  const { democracy } = parseEventLogs({ abi: factory, logs: launch.logs, eventName: 'DemocracySpawned' })[0].args;
  const council = getContract({ client, address: democracy, abi: governance });
  const start = await client.getBlockNumber() + 3n;
  const created = await mined(council.write.newProposalWithManifest([zeroHash, other, '0x', start, manifest], { account: sender }));
  const { approval } = parseEventLogs({ abi: governance, logs: created.logs, eventName: 'ProposalCreated' })[0].args;
  const ballot = getContract({ client, address: approval, abi: ballotAbi });
  await mineTo(start);
  if (enrolled) await mined(ballot.write.enroll([[reserve, holder]], { account: sender }));
  // The reserve's vote represents the holder through default delegation, never the reserve's own 900.
  await mined(ballot.write.voteDirect([2], { account: reserve }));
  await mined(ballot.write.voteDirect([1], { account: other }));
  await mineTo(await ballot.read.voteBlockEnd());
  await mined(token.write.transfer([other, 900n], { account: reserve }));
  const totals = [61n, enrolled ? 0n : 39n, 0n, 0n, enrolled ? 61n : 100n] as const;
  // Moving one unit in the enrolled assertion would flip the strict 60% result.
  await mined(ballot.write.assertTally([enrolled ? [60n, 1n, 0n, 0n, 61n] : totals, 'snapshot', sender], { account: sender, value: 8n }));
  const { election, report } = await exportElection(reader, approval);
  assert.equal(election.token, approval);
  assert.deepEqual(election.holders, [holder, enrolled ? reserve : other].map(a => a.toLowerCase()).sort());
  assert.equal(report.supply, 100n);
  assert.equal(report.approved, true);
  assert.equal(report.journalDigest, await ballot.read.journalDigest([totals]));
  const check = await checkOptimisticTally(reader, approval);
  assert.equal(check.expected.approve, 61n);
  assert.equal(check.matches, !enrolled);
  await mined(ballot.write.countHolders([election.holders], { account: sender }));
  await mined(ballot.write.resolveRecount({ account: sender }));
  await mined(ballot.write.finalize({ account: sender }));
  assert.equal(await ballot.read.results([2]), 61n);
  assert.equal(await ballot.read.results([1]), totals[1]);
  assert.equal(await ballot.read.result(), 2);
});
