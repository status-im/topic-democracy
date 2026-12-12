import assert from 'node:assert/strict';
import test from 'node:test';
import {
  concatHex, createPublicClient, custom, encodeFunctionData, getContract, keccak256, parseAbi,
  parseEther, parseEventLogs, stringToHex, toHex, zeroAddress, zeroHash
} from 'viem';
import type { Address } from 'viem';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import { proveNativeBalance } from '../../app/actions-ui/nativeEthProof.ts';
import { ballot, voteLeaf } from '../../utils/signedVote.ts';
import { startProofChain } from './proofChain.ts';

const assets = parseAbi(['function mint(uint256)', 'function generateTokens(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
const spawn = parseAbi([
  'function spawn(address,bytes32,address,(address source,bool specialize,address defaultDelegate),(address source,bool specialize,address defaultDelegate),uint256,uint8,uint256[3],bytes32) returns (address)',
  'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)'
]);
const governance = parseAbi(['function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
  'function executeProposal(address) returns (bool,bytes)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)']);
const factory = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)',
  'event InstanceCreated(address instance)']);
const track = parseAbi([
  'function submitBallots(bytes)', 'function processBatch(uint256,bytes)', 'function enroll(address[])',
  'function countHolders(address[])', 'function finalize()', 'function voteBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)', 'function results(uint8) view returns (uint256)',
  'function delegation() view returns (address)', 'function batchHash(uint256) view returns (bytes32)',
  'function voteSigned(bytes32)', 'function tabulateSigned(uint8,uint256,bytes32[],bytes)', 'function tabulateDelegated(address,bool)'
]);

for (const assetType of ['inherited MiniMe', 'regular ERC-20', 'native ETH'] as const) {
  test(`sponsored signed approval and veto votes settle with ${assetType} snapshot weights`, { timeout: 60_000 }, async t => {
    const { client, deploy, mined, mineTo } = await startProofChain(t);
    const [deployer, owner, recipient, approver, vetoer, relayer] = await client.getAddresses();
    const enrolled = assetType !== 'inherited MiniMe';
    const native = assetType === 'native ETH';
    const holder = native ? '0x1000000000000000000000000000000000000006' : owner;
    const plain = getContract({ address: await deploy('TestToken'), abi: assets, client });
    let weightSource: Address;
    if (native) {
      weightSource = await deploy('NativeETHWeight');
      await mined(client.sendTransaction({ account: deployer, to: holder, value: parseEther('3') }));
    } else if (enrolled) {
      await mined(plain.write.mint([100n], { account: holder }));
      weightSource = await deploy('ERC20StorageWeight', [plain.address, 1n, 0n]);
    } else {
      const parent = getContract({ address: await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Parent', 0, 'P', true]), abi: assets, client });
      const snapshot = await mined(parent.write.generateTokens([owner, 100n], { account: deployer, gas: 250_000n }));
      weightSource = await deploy('MiniMeToken', [zeroAddress, parent.address, snapshot.blockNumber, 'Child', 0, 'C', true]);
      await mined(parent.write.generateTokens([recipient, 30n], { account: deployer, gas: 250_000n }));
    }
    const proposals = enrolled ? await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory')
      : await deploy('PackedProposalFactory', [weightSource, zeroAddress, zeroHash]);
    const delegations = await deploy('DelegationFactory', [await deploy('Delegation')]);
    const democracies = getContract({ address: await deploy('DemocracyFactory', [delegations, proposals]), abi: spawn, client });
    const initial = (defaultDelegate: Address) => ({ source: zeroAddress, specialize: true, defaultDelegate });
    const manifest = keccak256(stringToHex(assetType));
    const launch = await mined(democracies.write.spawn([zeroAddress, zeroHash, weightSource, initial(approver), initial(vetoer),
      0n, 2, [8n, 8n, 25n], manifest], { account: deployer }));
    const [spawned] = parseEventLogs({ abi: spawn, logs: launch.logs, eventName: 'DemocracySpawned' });
    const democracy = getContract({ address: spawned.args.democracy, abi: governance, client });
    const start = await client.getBlockNumber() + 12n;
    const action = encodeFunctionData({ abi: assets, functionName: 'mint', args: [1n] });
    const created = await mined(democracy.write.newProposalWithManifest([zeroHash, plain.address, action, start, manifest], { account: deployer }));
    const [pair] = parseEventLogs({ abi: governance, eventName: 'ProposalCreated', logs: created.logs });
    const approval = getContract({ address: pair.args.approval, abi: track, client });
    const veto = getContract({ address: pair.args.veto, abi: track, client });
    const sign = (who: Address, proposal: Address, choice: 1 | 2) => client.signTypedData({ account: who, ...ballot(client.chain.id, proposal, choice) });
    // Compare the conserved electorate against every claim in a legacy election at the same block.
    const reference = await (async () => {
      if (enrolled) return;
      const old = getContract({ address: await deploy('ProposalFactory', [await deploy('Proposal')]), abi: factory, client });
      const creation = await mined(old.write.createProposal([weightSource, await approval.read.delegation(), manifest,
        25n, start, 8n, 2], { account: deployer }));
      const [event] = parseEventLogs({ abi: factory, eventName: 'InstanceCreated', logs: creation.logs });
      const legacy = getContract({ address: event.args.instance, abi: track, client });
      const signature = await sign(approver, legacy.address, 2);
      return { legacy, signature, root: voteLeaf(ballot(client.chain.id, legacy.address, 2), approver, signature) };
    })();
    const approvalClose = await approval.read.voteBlockEnd();
    const vetoClose = await veto.read.voteBlockEnd();

    await mineTo(start);
    if (enrolled) await mined(approval.write.enroll([[holder]], { account: relayer }));
    const approvalRecords = concatHex(['0x02', await sign(approver, approval.address, 2)]);
    const publication = await mined(approval.write.submitBallots([approvalRecords], { account: relayer }));
    assert.equal(await approval.read.batchHash([0n]), keccak256(approvalRecords));
    const commitment = reference && await mined(reference.legacy.write.voteSigned([reference.root], { account: relayer }));

    await mineTo(approvalClose);
    if (native) await mined(client.sendTransaction({ account: deployer, to: holder, value: parseEther('2') }));
    else await mined(client.writeContract({ address: enrolled ? plain.address : weightSource, abi: assets, functionName: 'transfer',
      args: [recipient, 40n], account: holder, gas: 200_000n }));
    if (enrolled) await mined(veto.write.enroll([[holder]], { account: relayer }));
    const vetoRecords = concatHex([toHex(1, { size: 1 }), await sign(vetoer, veto.address, 1)]);
    await mined(veto.write.submitBallots([vetoRecords], { account: relayer }));
    await mineTo(vetoClose + 1n);
    const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
    const submit: Parameters<typeof proveNativeBalance>[1] = call => mined(client.writeContract({ ...call, account: relayer }));
    if (enrolled) {
      for (const close of [approvalClose, vetoClose]) {
        if (native) await proveNativeBalance(reader, submit, weightSource, close, holder);
        else await proveERC20Weight(reader, submit, weightSource, close, holder);
      }
    }
    const replay = await mined(approval.write.processBatch([0n, approvalRecords], { account: relayer }));
    const count = await mined(approval.write.countHolders([[holder]], { account: relayer }));
    const approvalWeight = native ? parseEther('3') : 100n;
    assert.equal(await approval.read.results([2]), approvalWeight);
    if (reference && commitment) {
      const { legacy, signature } = reference;
      const reveal = await mined(legacy.write.tabulateSigned([2, 0n, [], signature], { account: relayer }));
      const claim = await mined(legacy.write.tabulateDelegated([holder, false], { account: relayer, gas: 400_000n }));
      assert.equal(await legacy.read.results([2]), approvalWeight);
      t.diagnostic(`one record, one holder, receipts in gas: publish ${publication.gasUsed}, replay ${replay.gasUsed}, count ${count.gasUsed}; legacy commit ${commitment.gasUsed}, reveal ${reveal.gasUsed}, claim ${claim.gasUsed}`);
    }
    // Approval and veto are bound to independent close blocks and delegations. Missing veto cannot authorize execution.
    await mineTo(await veto.read.tabulationBlockEnd() + 1n);
    await mined(approval.write.finalize({ account: relayer }));
    await assert.rejects(democracy.simulate.executeProposal([approval.address], { account: relayer }));
    await assert.rejects(veto.simulate.finalize({ account: relayer }));
    await mined(veto.write.processBatch([0n, vetoRecords], { account: relayer }));
    await mined(veto.write.countHolders([enrolled ? [holder] : [holder, recipient]], { account: relayer }));
    assert.equal(await veto.read.results([1]), native ? parseEther('5') : enrolled ? 60n : 100n);
    await mined(veto.write.finalize({ account: relayer }));
    await mined(democracy.write.executeProposal([approval.address], { account: relayer }));
    assert.equal(await plain.read.balanceOf([democracy.address]), 1n);
  });
}
