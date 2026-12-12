import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, getContract, parseAbi, parseEventLogs, zeroAddress, zeroHash, type Hash } from 'viem';
import { packBallots } from '../../app/actions-ui/packedInbox.ts';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import { proveNativeBalance } from '../../app/actions-ui/nativeEthProof.ts';
import type { SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from './proofChain.ts';

test('enrolled packed tracks allocate regular-token and native balances to a gasless, unenrolled default delegate', async t => {
  const { client, mined, deploy, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [relayer, holder, delegate] = await client.getAddresses();
  const inclusion = parseAbi(['event InstanceCreated(address instance)']);
  const instance = async (tx: Promise<Hash>) => parseEventLogs({ abi: inclusion, logs: (await mined(tx)).logs })[0].args.instance;
  const submit: SubmitProof = call => mined(client.writeContract({ ...call, account: relayer }));
  const delegationFactory = getContract({ client, address: await deploy('DelegationFactory', [await deploy('Delegation')]),
    abi: parseAbi(['function createDelegation(address,address,address) returns (address)']) });
  const delegation = await instance(delegationFactory.write.createDelegation([zeroAddress, relayer, delegate], { account: relayer }));
  const factory = getContract({ client, address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory'),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']) });
  const token = getContract({ client, address: await deploy('TestToken'),
    abi: parseAbi(['function mint(uint256)', 'function transfer(address,uint256) returns (bool)']) });
  await mined(token.write.mint([100n], { account: holder }));
  const tokenWeight = await deploy('ERC20StorageWeight', [token.address, 1n, 0n]);
  const nativeWeight = await deploy('NativeETHWeight');
  const abi = parseAbi(['function enroll(address[])', 'function enrolled(address) view returns (bool)', 'function submitBallots(bytes)',
    'function processBatch(uint256,bytes)', 'function countHolders(address[])', 'function finalize()', 'function result() view returns (uint8)',
    'function tabulated(address) view returns (address)', 'function voteBlockEnd() view returns (uint256)', 'function results(uint8) view returns (uint256)',
    'function coveredWeight() view returns (uint256)']);
  for (const native of [false, true]) {
    const adapter = native ? nativeWeight : tokenWeight;
    const start = await client.getBlockNumber() + 2n;
    const proposal = getContract({ client, address: await instance(factory.write.createProposal(
      [adapter, delegation, zeroHash, 2n, start, 6n, 2], { account: relayer })), abi });
    const close = await proposal.read.voteBlockEnd();
    await mineTo(start);
    await mined(proposal.write.enroll([[holder, holder]], { account: relayer }));
    assert.equal(await proposal.read.enrolled([delegate]), false);
    const choices: (1 | 2)[] = native ? [2, 1] : [2, 2];
    const records = packBallots(await Promise.all(choices.map(async choice => ({
      choice, signature: await client.signTypedData({ account: delegate, ...ballot(31337, proposal.address, choice) })
    }))));
    await mined(proposal.write.submitBallots([records], { account: relayer }));
    await mineTo(close);
    const weight = native ? await client.getBalance({ address: holder, blockNumber: close }) : 100n;
    if (native) await mined(client.sendTransaction({ account: holder, to: relayer, value: 10n ** 18n }));
    else await mined(token.write.transfer([relayer, 99n], { account: holder }));

    // Tallying can resume after its nominal window; every enrolled holder and accepted batch must still be included.
    await mineTo(close + 10n);
    await assert.rejects(proposal.simulate.finalize({ account: relayer }));
    await mined(proposal.write.processBatch([0n, records], { account: relayer }));
    await assert.rejects(proposal.simulate.finalize({ account: relayer }));
    await assert.rejects(proposal.simulate.countHolders([[delegate]], { account: relayer }));
    await assert.rejects(proposal.simulate.countHolders([[holder]], { account: relayer }));
    if (native) await proveNativeBalance(reader, submit, adapter, close, holder);
    else await proveERC20Weight(reader, submit, adapter, close, holder);
    await mined(proposal.write.countHolders([[holder, holder]], { account: relayer }));
    assert.equal(await proposal.read.coveredWeight(), weight);
    assert.equal((await proposal.read.tabulated([holder])).toLowerCase(), delegate.toLowerCase());
    assert.equal(await proposal.read.results([native ? 3 : 2]), weight);
    await mined(proposal.write.finalize({ account: relayer }));
    assert.equal(await proposal.read.result(), native ? 1 : 2);
  }
});
