import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicClient, custom, getContract, parseAbi, parseEventLogs, toFunctionSelector, zeroAddress, zeroHash } from 'viem';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import { optimisticAbi } from '../../app/actions-ui/optimistic.ts';
import { checkAssertionWindow, checkClaimWindow } from '../../app/actions-ui/proofSnapshot.ts';
import { readFactory } from '../../app/actions-ui/spawnFactory.ts';
import { exportElection } from '../../scripts/export-election.ts';
import { startProofChain } from './proofChain.ts';

const factoryAbi = parseAbi([
  'function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
  'event InstanceCreated(address instance)'
]);
const vote = parseAbi(['function voteDirect(uint8)']);
const verifierAbi = parseAbi(['function IMAGE() view returns(bytes32)']);

test('new proposals require a blank-aware implementation for both receipt electorates and claims', async t => {
  const { client, deploy } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const legacy = createPublicClient({ transport: custom({ request: async ({ method, params }) => {
    if (method === 'eth_call' && params[0].data.startsWith(toFunctionSelector('getVoteHash(uint8)'))) return zeroHash;
    return client.transport.request({ method, params });
  } }) });
  const source = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Votes', 0, 'V', true]);
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const image = await reader.readContract({ address: verifier, abi: verifierAbi, functionName: 'IMAGE' });
  for (const factory of [
    await deploy('VerifiedEnrolledProposalFactory', [source, verifier, image], 'PackedProposalFactory'),
    await deploy('PackedProposalFactory', [source, verifier, image]),
    await deploy('ProposalFactory', [await deploy('Proposal')])
  ]) {
    const at = await client.getBlockNumber();
    await readFactory(reader, factory, at);
    await assert.rejects(checkClaimWindow(legacy, source, factory, { tabulationDelay: '5', quorum: 1 }, at), /older .*tally format/);
  }
});

test('the mined closing block includes the last vote even when the only posting slot is the next block', async t => {
  const { client, deploy, mineTo, mined } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [sender, holder] = await client.getAddresses();
  const source = await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Votes', 0, 'V', true]);
  await mined(client.writeContract({ address: source, abi: parseAbi(['function generateTokens(address,uint256)']),
    functionName: 'generateTokens', args: [holder, 40n], account: sender }));
  const graph = await deploy('Delegation');
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const image = await reader.readContract({ address: verifier, abi: verifierAbi, functionName: 'IMAGE' });
  const factory = getContract({ client, abi: factoryAbi, address: await deploy('OptimisticProposalFactory',
    [source, false, verifier, image, zeroAddress, 8n, 4n, 3600n, 3600n, sender]) });
  const at = await client.getBlockNumber();
  const snapshot = await readFactory(reader, factory.address, at);
  const legacy = createPublicClient({ transport: custom({ request: async ({ method, params }) => {
    if (method === 'eth_call' && params[0].to.toLowerCase() === snapshot.base.toLowerCase() &&
        params[0].data.startsWith(toFunctionSelector('getVoteHash(uint8)'))) return zeroHash;
    return client.transport.request({ method, params });
  } }) });
  await assert.rejects(readFactory(legacy, factory.address, at), /older optimistic tally format/);
  await assert.rejects(checkClaimWindow(legacy, source, factory.address, { tabulationDelay: '5', quorum: 2 }, at),
    /older optimistic tally format/);
  for (const delay of ['0', '1']) {
    await assert.rejects(checkClaimWindow(reader, source, snapshot, { tabulationDelay: delay, quorum: 2 }, at), /at least 2 blocks/);
  }
  await checkClaimWindow(reader, source, snapshot, { tabulationDelay: '2', quorum: 2 }, at);
  await checkAssertionWindow(reader, source, true, { ...snapshot.dispute!, reviewBlocks: 3599n }, '0', at);

  // Previously launched tracks cannot change their periods. New launches reserve a confirmation.
  for (const delay of [1n, 2n]) {
    const start = await client.getBlockNumber() + 1n;
    const receipt = await mined(factory.write.createProposal([source, graph, zeroHash, delay, start, 4n, 2], { account: sender }));
    const address = parseEventLogs({ abi: factoryAbi, logs: receipt.logs })[0].args.instance;
    const close = start + 4n;
    await mineTo(close - 1n);
    await assert.rejects(exportElection(reader, address), /voting window has not closed/);
    await mined(client.writeContract({ address, abi: vote, functionName: 'voteDirect', args: [2], account: holder }));
    await mineTo(close + delay - 1n);
    const { report } = await exportElection(reader, address);
    assert.equal(report.approve, 40n);
    const posted = await mined(client.writeContract({ address, abi: optimisticAbi, functionName: 'assertTally',
      args: [[report.approve, 0n, 0n, 0n, 0n, report.eligibleWeight], 'ipfs://tally', sender], value: 8n, account: sender, gas: 600_000n }));
    assert.equal(posted.blockNumber, close + delay);
  }
});

test('the posting window allows for token approval and the required closing supply proof', async t => {
  const { client, deploy, mineTo, mined } = await startProofChain(t);
  const reader = createPublicClient({ transport: custom({ request: client.request }), cacheTime: 0 });
  const [account, treasury] = await client.getAddresses();
  const graph = await deploy('Delegation');
  const token = getContract({ client, address: await deploy('TestToken'),
    abi: parseAbi(['function mint(uint256)', 'function approve(address,uint256) returns(bool)']) });
  await mined(token.write.mint([40n], { account }));
  const verifier = await deploy('JournalFixture', [], 'PackedProposal.t');
  const image = await reader.readContract({ address: verifier, abi: verifierAbi, functionName: 'IMAGE' });
  const source = await deploy('ERC20StorageWeight', [token.address, 1n, 0n]);
  const view = await deploy('ERC20ViewWeight', [token.address, verifier, image]);
  const factory = getContract({ client, abi: factoryAbi, address: await deploy('OptimisticProposalFactory',
    [source, false, verifier, image, token.address, 8n, 4n, 3600n, 3600n, treasury]) });
  const at = await client.getBlockNumber();
  const { dispute } = await readFactory(reader, factory.address, at);
  assert.ok(dispute);
  await assert.rejects(checkAssertionWindow(reader, source, false, dispute, '2', at), /at least 3 blocks/);
  await checkAssertionWindow(reader, source, false, dispute, '3', at);
  await assert.rejects(checkAssertionWindow(reader, view, true, dispute, '3', at), /at least 4 blocks/);
  await checkAssertionWindow(reader, view, true, dispute, '4', at);
  await assert.rejects(checkClaimWindow(reader, source, factory.address, { tabulationDelay: '4', quorum: 2 }, at), /at least 5 blocks/);
  await checkClaimWindow(reader, source, factory.address, { tabulationDelay: '5', quorum: 2 }, at);

  // An enrolled track can receive a blank, so a supply-based majority still needs time to prove supply.
  const settings = await readFactory(reader, factory.address, at);
  const enrolled = { ...settings, packed: { ...settings.packed!, enrolled: true } };
  await checkClaimWindow(reader, source, enrolled, { tabulationDelay: '3', quorum: 2 }, at);
  for (const quorum of [0, 1]) {
    await assert.rejects(checkClaimWindow(reader, source, enrolled, { tabulationDelay: '4', quorum }, at), /at least 5 blocks/);
    await checkClaimWindow(reader, source, enrolled, { tabulationDelay: '5', quorum }, at);
  }

  const start = at + 1n, close = start + 4n;
  const receipt = await mined(factory.write.createProposal([source, graph, zeroHash, 5n, start, 4n, 2], { account }));
  const address = parseEventLogs({ abi: factoryAbi, logs: receipt.logs })[0].args.instance;
  await mined(client.writeContract({ address, abi: vote, functionName: 'voteDirect', args: [2], account }));
  await mineTo(close + 1n);
  const { report } = await exportElection(reader, address);
  await proveERC20Weight(reader, call => mined(client.writeContract({ ...call, account })), source, close);
  await mined(token.write.approve([address, 8n], { account }));
  const posted = await mined(client.writeContract({ address, abi: optimisticAbi, functionName: 'assertTally',
    args: [[report.approve, 0n, 0n, 0n, 0n, report.eligibleWeight], 'ipfs://tally', account], account, gas: 600_000n }));
  assert.equal(posted.blockNumber, close + 5n);
});
