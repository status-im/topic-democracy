import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  concatHex,
  getContract,
  parseAbi,
  parseAbiParameters,
  encodeAbiParameters,
  parseEventLogs,
  sha256,
  toHex,
  zeroAddress,
  zeroHash,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { relayConfig } from '../../relayer/config.ts';
import { createPublisher } from '../../relayer/publisher.ts';
import { startRelayer } from '../../relayer/server.ts';
import { RelayStore } from '../../relayer/store.ts';
import { privateBatchId, privateRelayId, privateInboxAbi } from '../../utils/privateEnvelope.ts';
import { findPrivateReceipt } from '../../app/actions-ui/privateInbox.ts';
import { exportPrivateElection } from '../../scripts/export-private-election.ts';
import { startProofChain } from '../integration/proofChain.ts';

function postJson(url: string, body: unknown) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function confirmed(url: string, id: Hex) {
  for (let attempt = 0; attempt < 100; ++attempt) {
    const status = await (await fetch(url + '/' + id)).json();
    if (status.state === 'confirmed') return status;
    await delay(50);
  }
  assert.fail('Sponsor did not confirm the publication');
}

test('ciphertext sponsor verifies before persisting, batches both envelopes and confirms their exact positions', async (t) => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const [sender, holder] = await client.getAddresses();
  const privateKey = generatePrivateKey(),
    sponsor = privateKeyToAccount(privateKey);
  await client.setBalance({ address: sponsor.address, value: 10n ** 18n });
  const verifier = await deploy('PrivateGroth16ShapeFixture', [], 'PrivateBatch.t');
  const token = await deploy('NativeETHWeight'),
    graph = await deploy('Delegation');
  const admission = toHex(1, { size: 32 }),
    tally = toHex(2, { size: 32 });
  const factory = getContract({
    client,
    address: await deploy('BatchPrivateProposalFactory', [
      token,
      true,
      verifier,
      admission,
      tally,
      sender,
      toHex(3, { size: 32 }),
    ]),
    abi: parseAbi([
      'function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
      'event InstanceCreated(address instance)',
    ]),
  });
  const start = (await client.getBlockNumber()) + 1n;
  const receipt = await mined(
    factory.write.createProposal([token, graph, zeroHash, 4n, start, 60n, 2], { account: sender })
  );
  const track = parseEventLogs({ abi: factory.abi, logs: receipt.logs })[0].args.instance;
  const privateTrack = getContract({
    client,
    address: track,
    abi: [
      ...privateInboxAbi,
      ...parseAbi([
        'function setEncryptionKey(bytes32)',
        'function voteEncrypted(bytes,bytes)',
        'function enroll(address[])',
        'function configDigest() view returns(bytes32)',
        'function admissionJournalDigest(uint256,address,bytes32) view returns(bytes32)',
      ]),
    ],
  });
  await mined(privateTrack.write.setEncryptionKey([toHex(42, { size: 32 })], { account: sender }));
  await mined(privateTrack.write.enroll([[holder]], { account: sender }));
  const files = await Promise.all(
    [1, 2].map(async (n) => {
      const envelope = toHex(n, { size: 166 });
      const journal = await privateTrack.read.admissionJournalDigest([0n, zeroAddress, sha256(envelope)]);
      return {
        version: 1,
        proposal: track,
        chainId: 31337,
        envelope,
        seal: concatHex([admission, journal, toHex(0, { size: 196 })]),
      };
    })
  );
  const tmp = await mkdtemp(join(tmpdir(), 'private-relay-'));
  const database = join(tmp, 'queue.sqlite');
  const config = relayConfig({
    RELAYER_RPC_URL: rpcUrl,
    RELAYER_PRIVATE_KEY: privateKey,
    RELAYER_TRACKS: track,
    RELAYER_PORT: '0',
    RELAYER_DB: database,
    RELAYER_POLL_MS: '500',
  });
  const service = await startRelayer(config);
  t.after(async () => {
    await service.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const address = service.server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port + '/v1/private-ballots';
  const post = (body: unknown) => postJson(url, body);
  assert.equal((await post({ ...files[0], choice: 2 })).status, 400);
  assert.equal((await post({ ...files[1], seal: files[0].seal })).status, 400);
  for (const file of files) {
    const response = await post(file);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ids: [privateRelayId(31337, track, file.envelope)] });
  }
  const id = privateRelayId(31337, track, files[1].envelope);
  const status = await confirmed(url, id);
  assert.equal(status.index, '1');
  assert.equal(await privateTrack.read.envelopeHashAt([1n]), sha256(files[1].envelope));
  const mixedCaseHash = ('0x' + sha256(files[1].envelope).slice(2).toUpperCase()) as Hex;
  for (const position of [1n, undefined]) {
    const inclusion = await findPrivateReceipt(client, track, mixedCaseHash, start, start + 60n, position);
    assert.equal(inclusion.match, 1n);
  }
  const incompleteLogs = client.extend(() => ({ getContractEvents: async () => [] }));
  assert.equal((await findPrivateReceipt(incompleteLogs, track, mixedCaseHash, start, start + 60n)).match, 1n);
  assert.equal((await findPrivateReceipt(incompleteLogs, track, mixedCaseHash, start, start + 60n, 1n)).match, 1n);
  assert.equal((await post(files[0])).status, 202);
  const batchUrl = url.replace('private-ballots', 'private-batches');
  const fresh = toHex(3, { size: 166 });
  const envelopes = [files[1].envelope, fresh, files[0].envelope];
  const configDigest = await privateTrack.read.configDigest();
  const groupJournal = sha256(
    encodeAbiParameters(parseAbiParameters('bytes32,bytes32,uint256,uint256,bytes32'), [
      configDigest,
      toHex(42, { size: 32 }),
      2n,
      BigInt(envelopes.length),
      sha256(concatHex(envelopes.map((e) => sha256(e)))),
    ])
  );
  const groupFile = {
    version: 1,
    chainId: 31337,
    track,
    envelopes,
    seal: concatHex([toHex(3, { size: 32 }), groupJournal, toHex(0, { size: 196 })]),
  };
  const submitGroup = (body: unknown) => postJson(batchUrl, body);
  assert.equal((await submitGroup({ ...groupFile, envelopes: [...envelopes].reverse() })).status, 400);
  const accepted = await submitGroup(groupFile);
  assert.equal(accepted.status, 202);
  const groupId = privateBatchId(31337, track, envelopes);
  assert.deepEqual(await accepted.json(), { ids: [groupId] });
  const batchStatus = await confirmed(batchUrl, groupId);
  assert.equal(batchStatus.index, undefined);
  assert.deepEqual(batchStatus.indices, ['1', '2', '0']);
  assert.equal(batchStatus.count, 3);
  // A restarted sponsor may have a smaller limit than when this recursive batch entered its queue.
  const restartedPath = join(tmp, 'reconfigured.sqlite');
  const previous = new RelayStore(restartedPath);
  try {
    previous.enqueueEncryptedBatch(31337, track, envelopes, groupFile.seal, 100, 100);
  } finally {
    previous.close();
  }
  const restarted = new RelayStore(restartedPath);
  try {
    const publisher = await createPublisher({ ...config, batchSize: 1 }, restarted);
    const nonce = await client.getTransactionCount({ address: sponsor.address });
    await publisher.tick();
    assert.equal(restarted.status(groupId)?.state, 'failed');
    assert.match(restarted.status(groupId)?.error ?? '', /publication limit/);
    assert.equal(await client.getTransactionCount({ address: sponsor.address }), nonce);
  } finally {
    restarted.close();
  }
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const payloads = db.prepare("SELECT payload FROM ballots WHERE format='private' ORDER BY rowid").all();
    assert.deepEqual(
      payloads.map((row) => JSON.parse(String(row.payload))),
      [...files.map(({ envelope, seal }) => ({ envelope, seal })), { envelopes, seal: groupFile.seal }]
    );
    assert.equal(db.prepare('SELECT admitted FROM track_usage').get()?.admitted, 5);
  } finally {
    db.close();
  }
  const direct = toHex(4, { size: 166 });
  const directHash = sha256(direct);
  const directJournal = await privateTrack.read.admissionJournalDigest([1n, holder, directHash]);
  const directSeal = concatHex([admission, directJournal, toHex(0, { size: 196 })]);
  await mined(privateTrack.write.voteEncrypted([direct, directSeal], { account: holder }));
  assert.equal((await findPrivateReceipt(client, track, directHash, start, start + 60n)).match, 3n);
  assert.equal((await findPrivateReceipt(incompleteLogs, track, directHash, start, start + 60n)).match, undefined);
  assert.equal((await findPrivateReceipt(incompleteLogs, track, directHash, start, start + 60n, 3n)).match, 3n);
  await mineTo(start + 61n);
  const exported = await exportPrivateElection(client, track);
  assert.deepEqual(
    exported.inbox,
    [...[files[0].envelope, files[1].envelope, fresh].map(envelope => ({ kind: 0, caller: zeroAddress, envelope })),
      { kind: 1, caller: holder, envelope: direct }]
  );
  assert.deepEqual(exported.holders, [holder.toLowerCase()]);
});

test('reopening a private group restores its envelope quota and clears its previous positions', () => {
  const store = new RelayStore(':memory:');
  try {
    const chain = 31337, track = zeroAddress, hash = toHex(1, { size: 32 }), block = { number: 40n, hash: zeroHash };
    const envelopes = [1, 2, 3].map(n => toHex(n, { size: 166 }));
    const { ids } = store.enqueueEncryptedBatch(chain, track, envelopes, '0x', 3, 10);
    store.markSubmitted(chain, track, ids, hash, '0x');
    store.confirm(hash, 5n, block, [[5n, 0n, 6n]]);
    assert.deepEqual(store.status(ids[0])?.indices, ['5', '0', '6']);
    store.reopenAnchor(chain, block.hash, [track]);
    const orphaned = store.status(ids[0]);
    assert.equal(orphaned?.state, 'submitted');
    assert.equal(orphaned?.index, undefined);
    assert.equal(orphaned?.indices, undefined);
    assert.throws(() => store.enqueueEncrypted(chain, track, toHex(4, { size: 166 }), '0x', 3, 10), /queue is full/);
    store.confirm(hash, 9n, { number: 41n, hash: toHex(2, { size: 32 }) }, [[9n, 10n, 11n]]);
    assert.equal(store.status(ids[0])?.index, '9');
    assert.deepEqual(store.status(ids[0])?.indices, ['9', '10', '11']);
    store.enqueueEncrypted(chain, track, toHex(4, { size: 166 }), '0x', 3, 10);
  } finally {
    store.close();
  }
});

test('an orphaned expiry restores the full quota of a queued encrypted batch', t => {
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const chain = 31337, track = zeroAddress, block = { number: 40n, hash: zeroHash };
  const envelopes = [1, 2, 3].map(n => toHex(n, { size: 166 }));
  const { ids: [id] } = store.enqueueEncryptedBatch(chain, track, envelopes, '0x', 3, 10);
  store.expire(chain, track, block);
  assert.equal(store.status(id)?.state, 'expired');
  store.reopenAnchor(chain, block.hash, [track]);
  assert.deepEqual(store.nextEncrypted(chain, track, 1), [{ id, envelopes, seal: '0x' }]);
  assert.throws(() => store.enqueueEncrypted(chain, track, toHex(4, { size: 166 }), '0x', 3, 10), /queue is full/);
  store.expire(chain, track, { number: 41n, hash: toHex(2, { size: 32 }) });
  assert.equal(store.status(id)?.state, 'expired');
});

test('upgrading a sponsor database preserves its pending public publication and receipt', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'queue.sqlite'),
    db = new DatabaseSync(path);
  const id = toHex(1, { size: 32 }),
    hash = toHex(2, { size: 32 }),
    raw = '0xaabb' as Hex;
  try {
    db.exec(`CREATE TABLE ballots(id TEXT UNIQUE,chain_id INTEGER,track TEXT,voter TEXT,choice INTEGER,signature TEXT,
      state TEXT,tx_hash TEXT,ordinal INTEGER,batch TEXT,error TEXT);
      CREATE TABLE outbox(chain_id INTEGER PRIMARY KEY,track TEXT,hash TEXT UNIQUE,raw TEXT);`);
    db.prepare('INSERT INTO ballots VALUES(?,31337,?,?,1,?,?,?,0,NULL,NULL)').run(
      id,
      zeroAddress,
      zeroAddress,
      '0x1234',
      'submitted',
      hash
    );
    db.prepare('INSERT INTO outbox VALUES(31337,?,?,?)').run(zeroAddress, hash, raw);
  } finally {
    db.close();
  }
  const migrated = new RelayStore(path);
  try {
    assert.deepEqual(migrated.pending(31337), { hash, raw, track: zeroAddress, ids: [id] });
    migrated.confirm(hash, 17n, { number: 42n, hash: zeroHash });
    assert.deepEqual(migrated.status(id), {
      id,
      track: zeroAddress,
      state: 'confirmed',
      transactionHash: hash,
      batch: '17',
      record: 0,
    });
  } finally {
    migrated.close();
  }
});
