import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFunctionData, getContract, keccak256, parseAbi, parseEther, parseEventLogs, stringToHex, zeroAddress, zeroHash } from 'viem';
import type { Address } from 'viem';
import { expandProofNodes } from '../../utils/storageProof.ts';
import { startProofChain } from './proofChain.ts';

const factoryAbi = parseAbi([
  'function spawn(address,bytes32,address,(address source,bool specialize,address defaultDelegate),(address source,bool specialize,address defaultDelegate),uint256,uint8,uint256[3],bytes32) returns (address)',
  'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)'
]);
const democracyAbi = parseAbi([
  'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
  'function addTopicWithManifest(bytes32,address,bytes32,uint256,uint8,uint256[3],address[],bytes4[],bytes32)',
  'function executeProposal(address) returns (bool,bytes)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)',
  'event TopicCreated(bytes32 indexed topic,bytes32 indexed parent,bytes32 manifestHash)',
  'event ProposalSettled(address indexed approval,uint8 outcome)'
]);
const trackAbi = parseAbi([
  'function voteDirect(uint8)', 'function voteBlockEnd() view returns (uint256)',
  'function tabulateDelegated(address,bool)', 'function tabulationBlockEnd() view returns (uint256)',
  'function tabulated(address) view returns (address)', 'function results(uint8) view returns (uint256)',
  'function finalize()', 'function isApproved() view returns (bool)'
]);

test('native ETH held at two closing blocks counts for independently delegated approval and veto votes',
  { timeout: 60_000 }, async t => {
    const { client, deploy, mined, mineTo, readHeader } = await startProofChain(t);
    const [deployer, funder, approvalDelegate, vetoDelegate, relayer] = await client.getAddresses();
    const holder = '0x1000000000000000000000000000000000000001';
    const absent = '0x1000000000000000000000000000000000000002';
    const adapter = getContract({ client, address: await deploy('NativeETHWeight'), abi: parseAbi([
      'function pinBlock(uint256)', 'function proveBlock(uint256,bytes)', 'function proveBalance(uint256,address,bytes[])',
      'function balanceOfAt(address,uint256) view returns (uint256)'
    ]) });
    const proposalFactory = await deploy('ProposalFactory', [await deploy('Proposal')]);
    const delegations = await deploy('DelegationFactory', [await deploy('Delegation')]);
    const factory = getContract({ client, address: await deploy('DemocracyFactory', [delegations, proposalFactory]), abi: factoryAbi });
    const network = (defaultDelegate: Address) => ({ source: zeroAddress, specialize: true, defaultDelegate });
    const periods = [8n, 5n, 40n] as const;
    const manifest = keccak256(stringToHex('Native ETH electorate'));
    const launch = await mined(factory.write.spawn([zeroAddress, zeroHash, adapter.address,
      network(approvalDelegate), network(vetoDelegate), 0n, 2, periods, manifest], { account: deployer }));
    const [spawned] = parseEventLogs({ abi: factoryAbi, logs: launch.logs, eventName: 'DemocracySpawned' });
    const democracy = getContract({ client, address: spawned.args.democracy, abi: democracyAbi });

    // Only the funding account pays transaction gas. The holder simply receives ordinary ETH.
    const fund = (amount: string) => mined(client.sendTransaction({ account: funder, to: holder, value: parseEther(amount) }));
    await fund('3');
    assert.equal(await adapter.read.balanceOfAt([holder, await client.getBlockNumber()]), parseEther('3'));
    const topic = keccak256(stringToHex('Operations'));
    const action = encodeFunctionData({ abi: democracyAbi, functionName: 'addTopicWithManifest',
      args: [topic, proposalFactory, zeroHash, 0n, 2, periods, [], [], manifest] });
    const start = await client.getBlockNumber() + periods[0] + 2n;
    const submission = await mined(democracy.write.newProposalWithManifest([zeroHash, democracy.address, action, start, manifest], { account: deployer }));
    const [proposal] = parseEventLogs({ abi: democracyAbi, logs: submission.logs, eventName: 'ProposalCreated' });
    const approval = getContract({ client, address: proposal.args.approval, abi: trackAbi });
    const veto = getContract({ client, address: proposal.args.veto, abi: trackAbi });
    const approvalClose = await approval.read.voteBlockEnd();
    const vetoClose = await veto.read.voteBlockEnd();
    await mineTo(start);
    await mined(approval.write.voteDirect([2], { account: approvalDelegate }));
    await mineTo(approvalClose);
    await fund('2');
    await mined(veto.write.voteDirect([1], { account: vetoDelegate }));
    await mineTo(vetoClose);
    await fund('1');
    assert.equal(await client.getBalance({ address: holder }), parseEther('6'));

    async function proofAt(address: Address, blockNumber: bigint) {
      const witness = await client.getProof({ address, blockNumber, storageKeys: [] });
      return expandProofNodes(witness.accountProof, keccak256(address));
    }
    for (const close of [approvalClose, vetoClose]) {
      await mined(adapter.write.pinBlock([close], { account: relayer }));
      await mined(adapter.write.proveBlock([close, await readHeader(close)], { account: relayer }));
    }
    // Snapshot mismatch and an unproven account must both fail. A proven absent account is worth zero.
    const approvalProof = await proofAt(holder, approvalClose);
    await assert.rejects(adapter.simulate.proveBalance([vetoClose, holder, approvalProof], { account: relayer }));
    await assert.rejects(adapter.read.balanceOfAt([absent, approvalClose]));
    await mined(adapter.write.proveBalance([approvalClose, absent, await proofAt(absent, approvalClose)], { account: relayer }));
    assert.equal(await adapter.read.balanceOfAt([absent, approvalClose]), 0n);
    await mined(adapter.write.proveBalance([approvalClose, holder, approvalProof], { account: relayer }));
    await mined(adapter.write.proveBalance([vetoClose, holder, await proofAt(holder, vetoClose)], { account: relayer }));
    for (const track of [approval, veto]) {
      await mined(track.write.tabulateDelegated([holder, false], { account: relayer }));
    }
    assert.equal((await approval.read.tabulated([holder])).toLowerCase(), approvalDelegate.toLowerCase());
    assert.equal((await veto.read.tabulated([holder])).toLowerCase(), vetoDelegate.toLowerCase());
    assert.equal(await approval.read.results([2]), parseEther('3'));
    assert.equal(await veto.read.results([1]), parseEther('5'));
    await mineTo(await veto.read.tabulationBlockEnd() + 1n);
    await mined(approval.write.finalize({ account: relayer }));
    await mined(veto.write.finalize({ account: relayer }));
    assert.equal(await approval.read.isApproved(), true);
    assert.equal(await veto.read.isApproved(), false);
    const execution = await mined(democracy.write.executeProposal([approval.address], { account: relayer }));
    const [settled] = parseEventLogs({ abi: democracyAbi, logs: execution.logs, eventName: 'ProposalSettled' });
    const [created] = parseEventLogs({ abi: democracyAbi, logs: execution.logs, eventName: 'TopicCreated' });
    assert.equal(settled.args.outcome, 0);
    assert.equal(created.args.topic, topic);
  });
