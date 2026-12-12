import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getAddress, getContract, keccak256, parseAbi, parseEventLogs, toFunctionSelector, zeroHash, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { leafFor, makeFile, type SignedBallot } from '../../app/actions-ui/ballotFiles.ts';
import { packedAbi, packBallots } from '../../app/actions-ui/packedInbox.ts';
import { relayConfig } from '../../relayer/config.ts';
import { startRelayer } from '../../relayer/server.ts';
import { ballot } from '../../utils/signedVote.ts';
import { startProofChain } from '../integration/proofChain.ts';

test('sponsors valid HTTP submissions, preserves opposing votes and serves durable receipts from the CLI after restart', { timeout: 30_000 }, async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const chainId = client.chain.id;
  const [payer] = await client.getAddresses();
  const key = generatePrivateKey(), sponsor = privateKeyToAccount(key);
  const initialBalance = 10n ** 18n;
  await client.setBalance({ address: sponsor.address, value: initialBalance });
  const asset = await deploy('NativeETHWeight'), graph = await deploy('Delegation');
  const factory = getContract({ client, address: await deploy('EnrolledProposalFactory', [], 'PackedProposalFactory'),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)',
      'event InstanceCreated(address instance)']) });
  const start = await client.getBlockNumber() + 1n, duration = 50n;
  const creation = await mined(factory.write.createProposal([asset, graph, zeroHash, 4n, start, duration, 2], { account: payer }));
  const track = parseEventLogs({ abi: factory.abi, eventName: 'InstanceCreated', logs: creation.logs })[0].args.instance;
  const alice = privateKeyToAccount(generatePrivateKey()), bob = privateKeyToAccount(generatePrivateKey());
  const vote = async (signer: typeof alice, choice: SignedBallot['choice']): Promise<SignedBallot> => ({
    voter: signer.address, choice, signature: await signer.signTypedData(ballot(chainId, track, choice))
  });
  const [a, b, conflict, extra] = await Promise.all([vote(alice, 2), vote(bob, 4), vote(alice, 1), vote(bob, 2)]);
  const dir = await mkdtemp(join(tmpdir(), 'topic-ballot-http-'));
  const settings = { RELAYER_RPC_URL: rpcUrl, RELAYER_PRIVATE_KEY: key, RELAYER_TRACKS: track,
    RELAYER_PORT: '0', RELAYER_DB: join(dir, 'queue.sqlite'), RELAYER_POLL_MS: '100', RELAYER_TRACK_LIMIT: '3' };
  const config = relayConfig(settings);
  let service: Awaited<ReturnType<typeof startRelayer>> | undefined;
  let stopChild: (() => Promise<void>) | undefined;
  t.after(async () => {
    await service?.close();
    await stopChild?.();
    await rm(dir, { recursive: true, force: true });
  });
  service = await startRelayer(config);
  assert.equal(service.address, sponsor.address);
  const address = service.server.address();
  assert.ok(address && typeof address === 'object');
  let endpoint = 'http://127.0.0.1:' + address.port + '/ballots';
  const post = (body: unknown, headers = { 'Content-Type': 'application/json' }) =>
    fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  const get = (id: Hex) => fetch(endpoint + '/' + id);
  const file = makeFile(chainId, track, [a, b, a, conflict]);
  const ids = [a, b, conflict].map(v => leafFor(chainId, track, v));
  assert.equal((await get(ids[0])).status, 404);
  const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');
  assert.equal((await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await post(file, { 'Content-Type': 'text/plain' })).status, 415);
  const oversized = await post('x'.repeat(512 * 1024));
  assert.equal(oversized.status, 413);
  assert.notEqual(oversized.headers.get('connection'), 'close');
  assert.match((await oversized.json()).error, /512 KiB/);
  assert.equal((await post({ ...file, chainId: chainId + 1 })).status, 400);
  assert.equal((await post({ ...file, proposal: graph })).status, 403);
  assert.equal((await post(makeFile(chainId, track, [b, { ...a, voter: bob.address }]))).status, 400);
  assert.equal((await get(ids[1])).status, 404);

  // A two-choice track can accept these bytes but would silently skip Bob's blank.
  const realFetch = globalThis.fetch;
  const legacy = t.mock.method(globalThis, 'fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string') {
      const request = JSON.parse(init.body);
      if (request.method === 'eth_call' && request.params[0].data.startsWith(toFunctionSelector('getVoteHash(uint8)'))) {
        return Response.json({ jsonrpc: '2.0', id: request.id, result: '0x' });
      }
    }
    return realFetch(url, init);
  });
  assert.equal((await post(file)).status, 409);
  assert.equal((await get(ids[0])).status, 404);
  legacy.mock.restore();

  const accepted = await post(file);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { ids });
  assert.equal((await post(makeFile(chainId, track, [a, extra]))).status, 429);
  assert.equal((await get(leafFor(chainId, track, extra))).status, 404);
  let receipt;
  for (let attempt = 0; attempt < 100; ++attempt) {
    receipt = await (await get(ids[0])).json();
    if (receipt.state === 'confirmed') break;
    await delay(75);
  }
  assert.equal(receipt?.state, 'confirmed');
  const hash = receipt.transactionHash as Hex;
  const contract = getContract({ client, address: track, abi: packedAbi });
  assert.equal(await contract.read.batchCount(), 1n);
  assert.equal(await contract.read.inboxCount(), 3n);
  assert.equal(await contract.read.batchHash([0n]), keccak256(packBallots([a, b, conflict])));
  assert.equal(getAddress((await client.getTransaction({ hash })).from), sponsor.address);
  assert.ok(await client.getBalance({ address: sponsor.address }) < initialBalance);
  for (const voter of [alice, bob]) {
    assert.equal(await client.getBalance({ address: voter.address }), 0n);
    assert.equal(await client.getTransactionCount({ address: voter.address }), 0);
  }

  await mineTo(start + duration + 1n);
  await service.close();
  service = undefined;
  const entry = fileURLToPath(new URL('../../relayer/server.ts', import.meta.url));
  const child = spawn(process.execPath, [entry], { env: { ...settings, RELAYER_REQUESTS_PER_IP: '2' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const stopped = once(child, 'close');
  stopChild = async () => { child.kill(); await stopped; };
  let port;
  for await (const line of createInterface({ input: child.stdout })) {
    port = /^Ballot relayer listening on 127\.0\.0\.1:(\d+),/.exec(line)?.[1];
    if (port) break;
  }
  assert.ok(port, 'Relayer CLI exited before listening');
  endpoint = 'http://127.0.0.1:' + port + '/ballots';
  for (const [record, id] of ids.entries()) assert.deepEqual(await (await get(id)).json(), {
    id, track, state: 'confirmed', transactionHash: hash, batch: '0', record
  });
  assert.deepEqual(await (await post(file)).json(), { ids });
  assert.equal((await post(makeFile(chainId, track, [extra]))).status, 409);
  const throttled = await post(file);
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('Retry-After')) > 0);
  assert.equal((await get(ids[0])).status, 200);
  assert.equal(await client.getTransactionCount({ address: sponsor.address }), 1);
});
