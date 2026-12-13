import assert from 'node:assert/strict';
import test from 'node:test';
import { concatHex, createPublicClient, custom, getContract, parseAbi, parseEventLogs, toFunctionSelector, toHex, zeroAddress, zeroHash } from 'viem';
import type { Hash } from 'viem';
import { exportElection } from '../../scripts/export-election.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from './proofChain.ts';

const createdEvent = parseAbi(['event InstanceCreated(address instance)']);
const tokenAbi = parseAbi(['function generateTokens(address,uint256)', 'function transfer(address,uint256) returns (bool)']);
const factoryAbi = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)']);
const trackAbi = parseAbi([
  'function enroll(address[])', 'function submitBallots(bytes)', 'function voteDirect(uint8)', 'function processBatch(uint256,bytes)',
  'function countHolders(address[])', 'function results(uint8) view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
  'function pinSnapshot()', 'function journalDigest(uint256[5]) view returns (bytes32)'
]);
test('an independent recount reproduces signed and delegated claim totals for inherited MiniMe holders and native enrollment',
  { timeout: 60_000 }, async t => {
    const { client, deploy, mined, mineTo } = await startProofChain(t);
    const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
    const [payer, holder, intermediate, delegate, other] = await client.getAddresses();
    async function created(promise: Promise<Hash>) {
      return parseEventLogs({ abi: createdEvent, logs: (await mined(promise)).logs }).at(-1)!.args.instance;
    }
    const tokenFactory = await deploy('MiniMeTokenFactory', [], 'MiniMeToken');
    const parent = getContract({ client, abi: tokenAbi, address: await deploy('MiniMeToken', [tokenFactory, zeroAddress, 0n, 'Parent', 18, 'P', true]) });
    await mined(parent.write.generateTokens([holder, 100n], { account: payer }));
    const parentClose = await client.getBlockNumber();
    const token = getContract({ client, abi: tokenAbi, address: await deploy('MiniMeToken', [tokenFactory, parent.address, parentClose, 'Child', 18, 'C', true]) });
    await mined(parent.write.generateTokens([other, 99n], { account: payer }));
    const df = getContract({ client, address: await deploy('DelegationFactory', [await deploy('Delegation')]), abi: parseAbi(['function createDelegation(address) returns (address)']) });
    const graph = getContract({ client, address: await created(df.write.createDelegation([zeroAddress], { account: payer })), abi: parseAbi(['function delegate(address)']) });
    await mined(graph.write.delegate([intermediate], { account: holder }));
    await mined(graph.write.delegate([delegate], { account: intermediate }));
    const pf = getContract({ client, address: await deploy('PackedProposalFactory', [token.address, zeroAddress, zeroHash]), abi: factoryAbi });
    const start = await client.getBlockNumber() + 1n;
    const track = getContract({ client, address: await created(pf.write.createProposal([token.address, graph.address, zeroHash, 10n, start, 6n, 2], { account: payer })), abi: trackAbi });
    const sign = async (choice: 1 | 2) => concatHex([toHex(choice, { size: 1 }), await client.signTypedData({ ...ballot(31337, track.address, choice), account: delegate })]);
    const body = concatHex([await sign(1), await sign(2)]);
    await mined(track.write.submitBallots([body], { account: payer }));
    await mined(track.write.voteDirect([1], { account: delegate }));
    await mined(track.write.voteDirect([2], { account: delegate }));
    const close = await track.read.voteBlockEnd();
    await mineTo(close + 1n);
    await mined(graph.write.delegate([other], { account: holder }));
    await mined(token.write.transfer([other, 10n], { account: holder }));
    const result = await exportElection(reader, track.address);
    assert.deepEqual(result.election.holders, [holder.toLowerCase()]);
    assert.deepEqual(result.election.nodes, [holder, intermediate].map(a => a.toLowerCase()).sort());
    assert.equal(result.report.approve, 100n);
    assert.equal(result.report.supply, 100n);
    assert.equal(result.report.count, 4n);
    assert.equal(result.report.approved, true);
    // A legacy track rejects both new selectors. A failed read on a current track must stay visible.
    const withoutViews = (...views: string[]) => {
      const omitted = views.map(view => toFunctionSelector(view));
      return createPublicClient({ cacheTime: 0, transport: custom({ request: ({ method, params }) => {
        if (method === 'eth_call' && omitted.includes(params[0].data)) {
          params = [{ ...params[0], data: '0xffffffff' }, params[1]];
        }
        return client.transport.request({ method, params });
      } }, { retryCount: 0 }) });
    };
    assert.deepEqual(await exportElection(withoutViews('tallySource()', 'quorumPolicyCodeHash()'), track.address), result);
    await assert.rejects(exportElection(withoutViews('tallySource()'), track.address), /tallySource/);
    await mined(track.write.pinSnapshot({ account: payer }));
    assert.equal(result.report.journalDigest, await track.read.journalDigest([[100n, 0n, 0n, 0n, 100n]]));
    await assert.rejects(exportElection(reader, track.address, [other]), /Incomplete electorate/);
    await mined(track.write.processBatch([0n, body], { account: payer }));
    await mined(track.write.countHolders([[holder]], { account: payer }));
    assert.equal(await track.read.results([2]), result.report.approve);

    const ether = await deploy('NativeETHWeight');
    // The enrolled factory supports any reviewed adapter. The reference uses enrollment events for its census.
    const enrolledFactory = getContract({ client, abi: factoryAbi,
      address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory') });
    const next = await client.getBlockNumber() + 1n;
    const enrolled = getContract({ client, abi: trackAbi,
      address: await created(enrolledFactory.write.createProposal([ether, graph.address, zeroHash, 8n, next, 6n, 2], { account: payer })) });
    await mined(enrolled.write.enroll([[holder, zeroAddress]], { account: payer }));
    await mined(enrolled.write.voteDirect([1], { account: other }));
    const end = await enrolled.read.voteBlockEnd();
    await mineTo(end + 1n);
    const native = await exportElection(reader, enrolled.address);
    assert.deepEqual(native.election.holders, [zeroAddress, holder.toLowerCase()].sort());
    assert.equal(native.report.reject, await reader.getBalance({ address: holder, blockNumber: end }));
    assert.equal(native.report.supply, undefined);
    assert.equal(native.report.approved, false);
  });

test('complete regular ERC-20 elections discover passive closing holders from the underlying token', async t => {
  const { client, deploy, mined, mineTo } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [payer, holder, passive] = await client.getAddresses();
  const underlying = getContract({ client, address: await deploy('TestToken'), abi: parseAbi([
    'function mint(uint256)', 'function transfer(address,uint256) returns (bool)'
  ]) });
  await mined(underlying.write.mint([100n], { account: holder }));
  await mined(underlying.write.transfer([passive, 25n], { account: holder }));
  const source = await deploy('ERC20StorageWeight', [underlying.address, 1n, 0n]);
  const graph = await deploy('Delegation');
  const factory = getContract({ client, address: await deploy('PackedProposalFactory', [source, zeroAddress, zeroHash]), abi: factoryAbi });
  const start = await client.getBlockNumber() + 1n;
  const receipt = await mined(factory.write.createProposal([source, graph, zeroHash, 3n, start, 4n, 2], { account: payer }));
  const address = parseEventLogs({ abi: createdEvent, logs: receipt.logs })[0].args.instance;
  const track = getContract({ client, address, abi: trackAbi });
  await mined(track.write.voteDirect([2], { account: holder }));
  await mineTo(await track.read.voteBlockEnd() + 1n);
  await mined(underlying.write.transfer([holder, 25n], { account: passive }));
  const { election, report } = await exportElection(reader, address);
  assert.deepEqual(election.holders, [holder, passive].map(a => a.toLowerCase()).sort());
  assert.equal(report.approve, 75n);
  assert.equal(report.unrepresented, 25n);
  await assert.rejects(exportElection(reader, address, [holder]), /Incomplete electorate/);
});
