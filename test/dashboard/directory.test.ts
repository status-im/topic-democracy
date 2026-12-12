import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
  createPublicClient, createTestClient, custom, encodeFunctionData, getContract, http, parseAbi, parseEventLogs,
  publicActions, sha256, toHex, walletActions, zeroAddress, zeroHash,
} from 'viem';
import type { Address, EIP1193RequestFn, Hex } from 'viem';
import { foundry } from 'viem/chains';
import { GovernanceIndex } from '../../app/directory.ts';
import { deployLocal } from '../../scripts/deploy-local.ts';
import { encodeManifest, manifestStore } from '../../storage/manifest.ts';
import type { Manifest } from '../../storage/manifest.ts';

const factoryAbi = parseAbi([
  'function spawn(address,bytes32,address,(address source,bool specialize,address defaultDelegate),(address source,bool specialize,address defaultDelegate),uint256,uint8,uint256[3],bytes32) returns (address)',
  'function spawnWithPolicy(address,bytes32,address,(address source,bool specialize,address defaultDelegate),(address source,bool specialize,address defaultDelegate),uint256,uint8,uint256[3],bytes32,(address bondAsset,address proposalFactory,address[] quorumExceptions)) returns (address)',
  'event DemocracySpawned(address indexed democracy,address indexed parent,bytes32 indexed parentTopic,bytes32 manifestHash)',
]);
const democracyAbi = parseAbi([
  'function setQuorumExceptions(address[])',
  'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
  'function addTopicWithManifest(bytes32,address,bytes32,uint256,uint8,uint256[3],address[],bytes4[],bytes32)',
]);

test('directory follows canonical logs and verifies metadata independently of wallet availability', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-index-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const node = spawn('anvil', ['--host','127.0.0.1','--port','0','--hardfork','cancun','--chain-id','31337'], {
    stdio: ['ignore','pipe','inherit'], windowsHide: true,
  });
  const exited = once(node, 'close');
  t.after(async () => { node.kill(); await exited; });
  let rpcUrl: string | undefined;
  for await (const line of createInterface({ input: node.stdout })) {
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
    if (port) { rpcUrl = 'http://127.0.0.1:' + port; break; }
  }
  assert.ok(rpcUrl);
  const reserve = toHex(7, { size: 20 });
  const previous = process.env.TOPIC_QUORUM_EXCEPTIONS;
  t.after(() => {
    if (previous === undefined) delete process.env.TOPIC_QUORUM_EXCEPTIONS;
    else process.env.TOPIC_QUORUM_EXCEPTIONS = previous;
  });
  process.env.TOPIC_QUORUM_EXCEPTIONS = [reserve, reserve].join(',');
  const config = { ...await deployLocal(rpcUrl, join(dir, 'deployment.json')), gateways: [] };
  const chain = createTestClient({ mode: 'anvil', chain: foundry, transport: http(rpcUrl), cacheTime: 0 })
    .extend(publicActions).extend(walletActions);
  const [account] = await chain.getAddresses();
  const rpc = http(rpcUrl)({}).request;
  const historicalInputs = new Map<Hex, Hex>();
  const ranges: { from: bigint; to: bigint; succeeded: boolean }[] = [];
  const publicOnly = custom({ request: (async (args: Parameters<EIP1193RequestFn>[0]) => {
    assert.ok(['eth_getBlockByNumber','eth_getLogs','eth_call','eth_getTransactionByHash','eth_getTransactionReceipt'].includes(args.method),
      'Unexpected read-only RPC method ' + args.method);
    if (args.method === 'eth_getLogs') {
      const [filter] = args.params as [{ fromBlock: Hex; toBlock: Hex }];
      const from = BigInt(filter.fromBlock), to = BigInt(filter.toBlock);
      const succeeded = to - from < 3n;
      ranges.push({ from, to, succeeded });
      if (!succeeded) throw new Error('Provider allows at most three blocks per query.');
    }
    if (args.method === 'eth_getTransactionByHash') {
      const input = historicalInputs.get((args.params as [Hex])[0]);
      if (input) return { ...await rpc(args), input };
    }
    return rpc(args);
  }) as EIP1193RequestFn }, { retryCount: 0 });
  const reader = createPublicClient({ chain: foundry, transport: publicOnly, cacheTime: 0 });
  const blocks = new Map<Hex, Uint8Array<ArrayBuffer>>();
  const store = manifestStore({
    async put(bytes, digest) { blocks.set(digest, bytes); },
    async get(digest) {
      const bytes = blocks.get(digest);
      if (!bytes) throw new Error('Manifest unavailable.');
      return bytes;
    },
  });
  function save(manifest: Manifest) {
    const bytes = encodeManifest(manifest), digest = sha256(bytes);
    blocks.set(digest, bytes);
    return digest;
  }
  const index = new GovernanceIndex(reader, config, store);
  const factory = getContract({ address: config.addresses.DemocracyFactory, abi: factoryAbi, client: chain });
  const fresh = { source: zeroAddress, specialize: true, defaultDelegate: zeroAddress };
  const launch = async (parent: Address, title: string, override: Manifest['context'] = {}, exceptions?: Address[]) => {
    const digest = save({ version: 1, kind: 'democracy', chainId: foundry.id, title, description: '',
      context: { parent, parentTopic: zeroHash, token: config.addresses.MiniMeToken, approval: fresh, veto: fresh, ...override } });
    const args = [parent, zeroHash, config.addresses.MiniMeToken, fresh, fresh, 0n, 2, [3n, 7n, 12n], digest] as const;
    const hash = exceptions
      ? await factory.write.spawnWithPolicy([...args, { bondAsset: zeroAddress, proposalFactory: zeroAddress, quorumExceptions: exceptions }], { account })
      : await factory.write.spawn(args, { account });
    const receipt = await chain.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return parseEventLogs({ abi: factoryAbi, logs: receipt.logs })[0].args.democracy;
  };

  await chain.mine({ blocks: 11 });
  const bootstrap = await index.scan();
  assert.deepEqual(bootstrap.directory.democracies.map(d => d.address), [config.addresses.Democracy]);
  assert.deepEqual(bootstrap.directory.democracies[0].quorumExceptions, [reserve]);
  assert.ok(ranges.some(r => !r.succeeded));
  assert.ok(ranges.filter(r => r.succeeded).every(r => r.to - r.from < 3n));
  const snapshot = await chain.snapshot();
  const child = await launch(config.addresses.Democracy, 'Orphaned democracy');
  const grandchild = await launch(child, 'Orphaned grandchild');
  ranges.length = 0;
  const expanded = await index.scan();
  assert.ok(ranges.every(r => r.from === bootstrap.head + 1n));
  assert.deepEqual((await index.hydrate(expanded.directory)).democracies.map(d => d.title),
    ['Root democracy','Orphaned democracy','Orphaned grandchild']);

  await chain.revert({ id: snapshot });
  const rootPolicy = { stake: '0', quorum: 2, startDelay: '3', votingDelay: '7', tabulationDelay: '12' };
  const sibling = await launch(config.addresses.Democracy, 'Replacement child', { policy: rootPolicy, quorumExceptions: [] });
  assert.equal(sibling, child, 'A different history can reuse the same contract address');
  await chain.mine({ blocks: 2 });
  ranges.length = 0;
  const canonical = await index.scan();
  assert.ok(ranges.some(r => r.from === BigInt(config.deploymentBlock)), 'Replay begins at the configured block');
  const directory = await index.hydrate(canonical.directory);
  assert.deepEqual(directory.democracies.map(d => d.title), ['Root democracy','Replacement child']);
  assert.deepEqual(directory.democracies[0].quorumExceptions, [reserve]);
  assert.deepEqual(directory.democracies[1].quorumExceptions ?? [], []);
  assert.ok(!directory.topics.some(topic => topic.democracy === grandchild));

  const democracy = getContract({ address: child, abi: democracyAbi, client: chain });
  const authorities = await launch(child, 'Misstated approval role', { approval: { ...fresh, source: account } });
  const badVeto = await launch(child, 'Misstated veto role', { veto: { ...fresh, specialize: false } });
  const badParent = await launch(child, 'Misstated parent', { parent: config.addresses.Democracy });
  const misplaced = await launch(child, 'Misstated parent topic', { parentTopic: sha256('0xff') });
  const badPolicy = await launch(child, 'Misstated quorum', { policy: { ...rootPolicy, quorum: 1 } });
  const badExceptions = await launch(child, 'Misstated exclusions', { quorumExceptions: [account] });
  const matchingSet = await launch(child, 'Overlapping roles',
    { quorumExceptions: [account.toLowerCase(), reserve, '0x' + account.slice(2).toUpperCase()] }, [reserve, account, reserve]);
  const omittedSet = await launch(child, 'Missing reserve', { quorumExceptions: [] }, [reserve]);
  // Seed governed topics directly on the isolated fixture. The viem governance suite
  // independently exercises exactly this self-call through a passed proposal.
  await chain.setBalance({ address: child, value: 10n ** 18n });
  await chain.impersonateAccount({ address: child });
  await chain.waitForTransactionReceipt({ hash: await democracy.write.setQuorumExceptions([[account]], { account: child }) });
  const policy = { ...rootPolicy, stake: '100' };
  const invalid: Manifest['context'][] = [
    { democracy: config.addresses.Democracy }, { topic: zeroHash }, { parent: sha256('0xee') },
    { policy: rootPolicy }, { policy: { ...policy, quorum: 1 } }, { policy: { ...policy, startDelay: '2' } },
    { policy: { ...policy, votingDelay: '8' } }, { policy: { ...policy, tabulationDelay: '13' } }, { policy: null },
  ];
  const contexts = [...invalid, { policy }, {}];
  const topicIds = contexts.map((_, i) => sha256(toHex(i + 1)));
  for (const [i, id] of topicIds.entries()) {
    const context = { democracy: child, topic: id, parent: zeroHash, proposalFactory: config.addresses.ProposalFactory, ...contexts[i] };
    const digest = save({ version: 1, kind: 'topic', chainId: foundry.id, title: 'Governed topic', description: '', context });
    const hash = await democracy.write.addTopicWithManifest([id, config.addresses.ProposalFactory, zeroHash, 100n,
      2, [3n, 7n, 12n], [], [], digest], { account: child, gas: 1_500_000n });
    assert.equal((await chain.waitForTransactionReceipt({ hash })).status, 'success');
  }
  await chain.stopImpersonatingAccount({ address: child });
  const raw = (await index.scan()).directory;
  const amended = await index.hydrate(raw);
  for (const address of [authorities, badVeto, badParent, misplaced, badPolicy, badExceptions]) {
    const launch = amended.democracies.find(d => d.address === address)!;
    assert.ok(launch.metadataError, 'Mismatched launch context must not supply trusted labels');
    assert.equal(launch.manifest, undefined);
    assert.deepEqual(launch.launch?.approval, fresh);
    assert.deepEqual(launch.launch?.veto, fresh);
    assert.equal(launch.launch?.token, config.addresses.MiniMeToken);
  }
  // Pruned transaction bodies still leave the root topic available to validate policy.
  const withoutLaunch = (address: Address) => index.enrich({ ...raw.democracies.find(d => d.address === address)!, launch: undefined }, 'democracy');
  assert.match((await withoutLaunch(badPolicy)).metadataError ?? '', /policy/);
  assert.match((await withoutLaunch(badExceptions)).metadataError ?? '', /quorum exceptions/);
  assert.match((await withoutLaunch(omittedSet)).metadataError ?? '', /quorum exceptions/);
  assert.equal(amended.democracies.find(d => d.address === matchingSet)!.manifest?.title, 'Overlapping roles');
  assert.equal((await withoutLaunch(matchingSet)).manifest?.title, 'Overlapping roles');
  assert.deepEqual((await withoutLaunch(sibling)).quorumExceptions, [account]);
  assert.equal((await withoutLaunch(sibling)).manifest?.title, 'Replacement child');
  for (const [i, id] of topicIds.entries()) {
    const topic = amended.topics.find(t => t.id === id)!;
    assert.equal(topic.stake, 100n);
    if (i >= invalid.length) {
      assert.equal(topic.manifest?.title, 'Governed topic');
      continue;
    }
    assert.equal(topic.manifest, undefined);
    assert.notEqual(topic.title, 'Governed topic');
    assert.ok(topic.metadataError, 'Mismatched governed topic context must remain unverified');
  }
  const configured = raw.topics.find(t => t.id === topicIds[invalid.length])!;
  assert.equal((await index.enrich({ ...configured, proposalFactory: account }, 'topic')).manifest?.title, 'Governed topic',
    'A later factory change does not invalidate the original policy');
  const beforeProposals = await chain.snapshot();
  const blank: Manifest = { version: 1, kind: 'proposal', chainId: foundry.id, title: 'Mint budget', context: { democracy: child },
    description: 'A decision', action: { topic: zeroHash, destination: account, data: '0x1234' } };
  const mismatch = save({ ...blank, title: 'Different destination', action: { ...blank.action!, destination: child } });
  const wrongNetwork = save({ ...blank, title: 'Other network', chainId: 1 });
  const wrongKind = save({ version: 1, kind: 'topic', chainId: foundry.id, title: 'Wrong kind', description: '' });
  const corrupted = save({ ...blank, title: 'Modified content' });
  blocks.set(corrupted, encodeManifest(blank));
  const missing = save({ ...blank, title: 'Missing from gateway' });
  blocks.delete(missing);
  const matching = save(blank);
  const otherCommunity = save({ ...blank, context: { democracy: config.addresses.Democracy } });
  for (const digest of [matching, mismatch, wrongNetwork, wrongKind, corrupted, missing, otherCommunity]) {
    const start = await chain.getBlockNumber() + 8n;
    const hash = await democracy.write.newProposalWithManifest([zeroHash, account, '0x1234', start, digest], { account });
    assert.equal((await chain.waitForTransactionReceipt({ hash })).status, 'success');
  }
  const latest = await index.scan();
  assert.equal(latest.directory.proposals.length, 7);
  assert.ok(latest.directory.proposals.every(p => !p.verified && p.action?.destination === account));
  const hydrated = await index.hydrate(latest.directory);
  const get = (digest: Hex) => hydrated.proposals.find(p => p.digest === digest)!;
  assert.equal(get(matching).verified, true);
  assert.equal(get(matching).title, blank.title);
  const errors: [Hex, RegExp][] = [[mismatch, /on-chain action/], [wrongNetwork, /different chain/],
    [wrongKind, /record type/], [corrupted, /digest mismatch/], [missing, /unavailable/], [otherCommunity, /./]];
  for (const [digest, message] of errors) {
    assert.match(get(digest).metadataError ?? '', message);
    assert.equal(get(digest).verified, false);
    assert.deepEqual(get(digest).action, { destination: account, data: '0x1234' });
  }
  await chain.revert({ id: beforeProposals });
  const replacementHash = await democracy.write.newProposalWithManifest([zeroHash, account, '0xabcd',
    await chain.getBlockNumber() + 8n, matching], { account });
  assert.equal((await chain.waitForTransactionReceipt({ hash: replacementHash })).status, 'success');
  await chain.mine({ blocks: 7 });
  const replacement = (await index.scan()).directory;
  assert.equal(replacement.proposals.length, 1);
  const [onChain] = replacement.proposals;
  assert.equal(onChain.approval, get(matching).approval);
  assert.equal(onChain.veto, get(matching).veto);
  assert.equal(onChain.digest, matching);
  assert.deepEqual(onChain.action, { destination: account, data: '0xabcd' });
  // Previously hydrated entries must also lose verification when a reread fails.
  const rechecked = await index.hydrate({ ...replacement, proposals: [{ ...onChain, manifest: blank, verified: true }] });
  assert.equal(rechecked.proposals[0].verified, false);
  assert.equal(rechecked.proposals[0].manifest, undefined);
  assert.match(rechecked.proposals[0].metadataError ?? '', /on-chain action/);

  // Replay the original two-field spawnWithPolicy calldata against an equivalent launch event.
  const legacy = parseAbi(['function spawnWithPolicy(address,bytes32,address,(address,bool,address),(address,bool,address),uint256,uint8,uint256[3],bytes32,(address,address))']);
  const role = [zeroAddress, true, zeroAddress] as const;
  const digest = save({ version: 1, kind: 'democracy', chainId: foundry.id, title: 'Legacy', description: '' });
  const hash = await factory.write.spawn([child, zeroHash, config.addresses.MiniMeToken, fresh, fresh, 0n, 2, [3n, 7n, 12n], digest], { account });
  await chain.waitForTransactionReceipt({ hash });
  historicalInputs.set(hash, encodeFunctionData({ abi: legacy, functionName: 'spawnWithPolicy',
    args: [child, zeroHash, config.addresses.MiniMeToken, role, role, 0n, 2, [3n, 7n, 12n], digest, [zeroAddress, zeroAddress]] }));
  const last = (await index.scan()).directory.democracies.at(-1)!;
  assert.equal(last.launch?.proposalFactory, zeroAddress);
  assert.deepEqual(last.quorumExceptions ?? [], []);
});
