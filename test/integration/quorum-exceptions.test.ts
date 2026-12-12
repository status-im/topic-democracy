import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createPublicClient, custom, getContract, http, keccak256, parseAbi, parseEventLogs, toFunctionSelector, toHex, zeroAddress, zeroHash } from 'viem';
import { factory, governance, tokenAbi, track } from '../../app/actions-ui/contracts.ts';
import { optimisticAbi } from '../../app/actions-ui/optimistic.ts';
import { checkOptimisticTally } from '../../scripts/check-optimistic-tally.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from './proofChain.ts';
import { factoryAbi } from './proposalFactoryAbi.ts';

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

async function fullExceptionChain(t: TestContext) {
  const { client, deploy, mined, mineTo } = await startProofChain(t);
  const [sender, reserve, helper] = await client.getAddresses();
  const root = getContract({ client, address: await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Votes', 0, 'V', true]),
    abi: parseAbi(['function generateTokens(address,uint256)']) });
  await mined(root.write.generateTokens([sender, 100n], { account: sender }));
  await mined(root.write.generateTokens([reserve, 900n], { account: sender, gas: 250_000n }));
  // Scale down both the inheritance depth and the gas budget to keep the fixture small.
  let source = root.address;
  for (let i = 0; i < 12; ++i) {
    source = await deploy('MiniMeToken', [zeroAddress, source, await client.getBlockNumber(), 'Clone', 0, 'C', true]);
  }
  const owners = [reserve, ...Array.from({ length: 31 }, (_, i) => toHex(i + 1, { size: 20 }))];
  const policy = await deploy('QuorumExceptions', [owners]);
  const graph = await deploy('Delegation');
  return { client, deploy, mined, mineTo, sender, helper, source, policy, graph };
}

test('a full exception list can be processed under a fixed per-transaction gas budget', async t => {
  const { client, deploy, mined, mineTo, sender, helper, source, policy, graph } = await fullExceptionChain(t);
  const proposals = getContract({ client, abi: factoryAbi, address: await deploy('PackedProposalFactory', [source, zeroAddress, zeroHash]) });
  const start = await client.getBlockNumber() + 1n;
  const receipt = await mined(proposals.write.createProposalWithExceptions(
    [source, graph, zeroHash, 4n, start, 3n, 1, policy], { account: sender }));
  const address = parseEventLogs({ abi: factoryAbi, logs: receipt.logs })[0].args.instance;
  const ballot = getContract({ client, abi: ballotAbi, address });
  await mined(ballot.write.voteDirect([2], { account: sender }));
  await mineTo(start + 4n);
  await mined(ballot.write.countHolders([[sender]], { account: sender }));
  await mineTo(start + 8n);
  const budget = { account: helper, gas: 1_000_000n };
  assert.equal((await client.waitForTransactionReceipt({ hash: await ballot.write.finalize(budget) })).status, 'reverted');
  for (let i = 1n; i <= 4n; ++i) {
    await mined(ballot.write.cacheQuorumExceptions([8n], budget));
    assert.equal(await ballot.read.cachedExceptionCount(), 8n * i);
    assert.equal(await ballot.read.quorumSupply(), 100n);
  }
  await mined(ballot.write.finalize(budget));
  assert.equal(await ballot.read.result(), 2);
});

test('a cached optimistic claim can be checked at the uncached closing block under the same gas limit', async t => {
  const { client, deploy, mined, mineTo, sender, helper, source, policy, graph } = await fullExceptionChain(t);
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const proposals = getContract({ client, abi: factoryAbi, address: await deploy('OptimisticProposalFactory',
    [source, false, verifier, toHex(1, { size: 32 }), zeroAddress, 8n, 4n, 10n, 7n, sender]) });
  const start = await client.getBlockNumber() + 1n, close = start + 4n;
  const receipt = await mined(proposals.write.createProposalWithExceptions(
    [source, graph, zeroHash, 8n, start, 4n, 1, policy], { account: sender }));
  const address = parseEventLogs({ abi: factoryAbi, logs: receipt.logs })[0].args.instance;
  const ballot = getContract({ client, abi: ballotAbi, address });
  await mined(ballot.write.voteDirect([2], { account: sender }));
  await mineTo(close);
  const gas = 1_000_000n;
  for (let i = 0; i < 4; ++i) await mined(ballot.write.cacheQuorumExceptions([8n], { account: helper, gas }));
  const totals = [100n, 0n, 0n, 0n, 100n] as const;
  await mined(ballot.write.assertTally([totals, 'snapshot', sender], { account: sender, value: 8n, gas }));

  const supply = { account: address, address, gas, abi: tokenAbi, functionName: 'totalSupplyAt', args: [close] } as const;
  assert.equal(await client.readContract(supply), 100n);
  await assert.rejects(client.readContract({ ...supply, blockNumber: close }), /totalSupplyAt/);

  const views = ['quorumExceptions()', 'totalSupplyAt(uint256)', 'balanceOfAt(address,uint256)'].map(view => toFunctionSelector(view));
  const reader = createPublicClient({ cacheTime: 0, transport: custom({ request: ({ method, params }) => {
    if (method === 'eth_call') {
      const [call, block] = params;
      if (views.includes(call.data.slice(0, 10))) {
        assert.equal(call.from.toLowerCase(), address.toLowerCase());
        assert.equal(block, toHex(close));
      }
      params = [{ ...call, gas: toHex(gas) }, block];
    }
    return client.transport.request({ method, params });
  } }, { retryCount: 0 }) });
  const { election, report } = await exportElection(reader, address);
  assert.equal(election.token, address);
  assert.deepEqual(election.holders, [sender.toLowerCase()]);
  assert.equal(report.supply, 100n);
  assert.equal(report.journalDigest, await ballot.read.journalDigest([totals]));
  assert.equal((await checkOptimisticTally(reader, address)).matches, true);
});
