import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, getContract, keccak256, parseAbi, parseEventLogs, stringToHex, zeroAddress, zeroHash } from 'viem';
import { factory, governance, track } from '../../app/actions-ui/contracts.ts';
import { optimisticAbi, Phase } from '../../app/actions-ui/optimistic.ts';
import { startProofChain } from './proofChain.ts';

const settlement = parseAbi(['event ProposalSettled(address indexed approval,uint8 outcome)', 'function stakeEscrow() view returns(address)']);
const token = parseAbi(['function mint(uint256)', 'function approve(address,uint256) returns(bool)', 'function balanceOf(address) view returns(uint256)']);

test('a paired optimistic election executes after both reviews or refunds a cancelled pair with an unresolved veto', async t => {
  const { client, deploy, mined, mineTo } = await startProofChain(t);
  const [voter, asserter, observer, treasury, recipient] = await client.getAddresses();
  const source = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Votes', 0, 'V', true]);
  await mined(client.writeContract({ address: source, abi: parseAbi(['function generateTokens(address,uint256)']),
    functionName: 'generateTokens', args: [voter, 100n], account: voter }));
  const stake = getContract({ client, abi: token, address: await deploy('TestToken') });
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const image = await client.readContract({ address: verifier, abi: parseAbi(['function IMAGE() view returns(bytes32)']), functionName: 'IMAGE' });
  const proposals = await deploy('OptimisticProposalFactory', [source, false, verifier, image, zeroAddress, 101n, 25n, 5n, 7n, treasury]);
  const delegations = await deploy('DelegationFactory', [await deploy('Delegation')]);
  const democracies = getContract({ client, abi: factory, address: await deploy('DemocracyFactory', [delegations, proposals]) });
  const trust = { source: zeroAddress, specialize: true, defaultDelegate: zeroAddress };
  const manifest = keccak256(stringToHex('paired settlement'));
  const launch = await mined(democracies.write.spawnWithPolicy([zeroAddress, zeroHash, source, trust, trust, 3n, 2, [5n, 6n, 3n],
    manifest, { proposalFactory: proposals, bondAsset: stake.address, quorumExceptions: [] }], { account: voter }));
  const { democracy } = parseEventLogs({ abi: factory, logs: launch.logs, eventName: 'DemocracySpawned' })[0].args;
  const council = getContract({ client, address: democracy, abi: [...governance, ...settlement] as const });
  const escrow = await council.read.stakeEscrow();
  await mined(stake.write.mint([3n], { account: voter }));
  await mined(stake.write.approve([democracy, 3n], { account: voter }));
  const start = await client.getBlockNumber() + 6n;
  const action = encodeFunctionData({ abi: token, functionName: 'mint', args: [1n] });
  const created = await mined(council.write.newProposalWithManifest([zeroHash, stake.address, action, start, manifest], { account: voter }));
  const pair = parseEventLogs({ abi: governance, logs: created.logs, eventName: 'ProposalCreated' })[0].args;
  assert.equal(await stake.read.balanceOf([escrow]), 3n);
  assert.equal(await stake.read.balanceOf([voter]), 0n);
  const abi = [...track, ...optimisticAbi] as const;
  const approval = getContract({ client, address: pair.approval, abi });
  const veto = getContract({ client, address: pair.veto, abi });
  const approvalClose = start + 6n, vetoClose = approvalClose + 5n;
  await mineTo(start);
  await mined(approval.write.voteDirect([2], { account: voter }));
  await mineTo(approvalClose);
  await mined(veto.write.voteDirect([1], { account: voter }));
  const claim = { account: asserter, value: 101n };
  await mined(approval.write.assertTally([[100n, 0n, 0n, 0n, 100n], 'approval', asserter], claim));
  await mineTo(vetoClose);
  await mined(veto.write.assertTally([[0n, 100n, 0n, 0n, 100n], 'veto', asserter], claim));
  const lastReview = await veto.read.reviewEnd();
  assert.equal(lastReview, vetoClose + 1n + 5n);
  await mineTo(await approval.read.reviewEnd());
  await mined(approval.write.finalize({ account: voter }));
  assert.equal(await approval.read.phase(), Phase.Accepted);
  await mineTo(lastReview - 1n);
  const beforeDecision = await client.snapshot();

  await t.test('both reviews finish and the approved action executes once', async () => {
    await mineTo(lastReview);
    await mined(veto.write.finalize({ account: voter }));
    assert.equal(await veto.read.phase(), Phase.Accepted);
    const executed = await mined(council.write.executeProposal([pair.approval], { account: voter }));
    assert.equal(parseEventLogs({ abi: settlement, logs: executed.logs })[0].args.outcome, 0);
    assert.equal(await stake.read.balanceOf([democracy]), 1n);
    assert.equal(await stake.read.balanceOf([voter]), 3n);
    assert.equal(await stake.read.balanceOf([escrow]), 0n);
    await assert.rejects(council.simulate.executeProposal([pair.approval]), /Invalid proposal/);
  });

  await client.revert({ id: beforeDecision });
  await t.test('a last-block veto challenge prevents execution and both dispute deposits survive cancellation', async () => {
    const challenged = await mined(veto.write.challengeTally([await veto.read.claimId(), observer], { account: observer, value: 25n }));
    assert.equal(challenged.blockNumber, lastReview);
    assert.equal(await veto.read.responseEnd(), lastReview + 7n);
    const cutoff = await council.read.unfinishedCancellationBlock([pair.approval]);
    assert.equal(cutoff, vetoClose + 3n + 7201n);
    assert.equal(cutoff, await veto.read.recoveryBlock());
    assert.equal(cutoff, await approval.read.recoveryBlock() + 5n);
    await mineTo(cutoff - 1n);
    await assert.rejects(council.simulate.executeProposal([pair.approval]), /Veto not finalized/);
    await assert.rejects(council.simulate.cancelUnfinishedProposal([pair.approval], { blockTag: 'latest' }), /Cancellation unavailable/);
    const cancelled = await mined(council.write.cancelUnfinishedProposal([pair.approval], { account: voter, gas: 500_000n }));
    assert.equal(cancelled.blockNumber, cutoff);
    assert.equal(parseEventLogs({ abi: settlement, logs: cancelled.logs })[0].args.outcome, 4);
    assert.equal(await stake.read.balanceOf([democracy]), 0n);
    assert.equal(await stake.read.balanceOf([voter]), 3n);
    assert.equal(await stake.read.balanceOf([escrow]), 0n);
    await assert.rejects(council.simulate.executeProposal([pair.approval]), /Invalid proposal/);
    await mined(veto.write.expireAssertion({ account: voter }));
    const before = await client.getBalance({ address: recipient });
    for (const [ballot, account, amount] of [[approval, asserter, 101n], [veto, asserter, 101n], [veto, observer, 25n]] as const) {
      assert.equal(await ballot.read.credits([account]), amount);
      await mined(ballot.write.withdrawBond([recipient], { account }));
      assert.equal(await ballot.read.credits([account]), 0n);
    }
    assert.equal(await client.getBalance({ address: recipient }), before + 227n);
    for (const address of [pair.approval, pair.veto]) assert.equal(await client.getBalance({ address }), 0n);
  });
});
