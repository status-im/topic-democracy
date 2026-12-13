import assert from 'node:assert/strict';
import test from 'node:test';
import { startPrivateWalletProver } from '../../scripts/private-wallet-prover.ts';
import { toHex, zeroAddress } from 'viem';
import { readProvenEnvelope, walletPairing } from '../../app/actions-ui/privateInbox.ts';

test('a wallet prover accepts a single request from the paired origin', async t => {
  const origin = 'https://democracy.example';
  let calls = 0;
  const { server, pairing } = await startPrivateWalletProver(origin, async input => { ++calls; assert.equal(input, '{}'); return { ok: true }; });
  t.after(() => server.close());
  const { url, bearer } = walletPairing(pairing);
  const headers = { Origin: origin, Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' };
  const send = (replacements: Record<string,string> = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...replacements }, body: '{}' });
  assert.throws(() => walletPairing(pairing.replace('127.0.0.1', 'prover.example')));
  assert.throws(() => walletPairing(pairing.replace(/#.*/, '')));
  assert.equal((await send({ Origin: 'https://another.example' })).status, 403);
  assert.equal((await send({ Authorization: 'Bearer invalid' })).status, 403);
  assert.equal(calls, 0);
  assert.equal((await fetch(url, { method: 'OPTIONS', headers: { Origin: origin } })).status, 204);
  const ok = await send();
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { ok: true }); assert.equal(calls, 1);
  await assert.rejects(send());
});

test('portable private files accept only public enrollment-independent ballot data', () => {
  const track = '0x0000000000000000000000000000000000000001';
  const common = { version: 1, chainId: 31337, envelope: toHex(1, { size: 166 }), seal: toHex(1, { size: 260 }) };
  const sponsored = { ...common, proposal: track };
  const local = { ...common, track, kind: 0, caller: zeroAddress };
  assert.deepEqual(readProvenEnvelope(sponsored, 31337, track), local);
  assert.deepEqual(readProvenEnvelope(local, 31337, track), local);
  assert.throws(() => readProvenEnvelope({ ...local, choice: 2 }, 31337, track));
  assert.throws(() => readProvenEnvelope({ ...sponsored, signature: '0x' }, 31337, track));
  assert.throws(() => readProvenEnvelope(local, 1, track));
  assert.throws(() => readProvenEnvelope({ ...local, kind: 1 }, 31337, track));
});
