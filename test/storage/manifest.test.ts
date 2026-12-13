import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { sha256, toFunctionSelector, toHex, zeroAddress, zeroHash } from 'viem'
import { cidForDigest, createManifestStore, decodeManifest, digestForCid, encodeManifest,
  MAX_MANIFEST_BYTES, type Manifest } from '../../storage/manifest.ts'
import { createPublisher, publisherConfig } from '../../storage/server.ts'
import { startKubo } from './kubo.ts'

const topic: Manifest = { version: 1, kind: 'topic', chainId: 31337, title: 'Subsidies', description: 'Community grants' }
const encoded = encodeManifest(topic)
const digest = sha256(encoded)
const cid = cidForDigest(digest)

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

test('raw CIDv1 SHA-256 roundtrip; stable encoding; invalid schema, codecs and sizes', () => {
  assert.equal(digestForCid(cid), digest)
  assert.deepEqual(decodeManifest(encoded), topic)
  const reversed = Object.fromEntries(Object.entries(topic).reverse()) as Manifest
  assert.deepEqual(encodeManifest(reversed), encoded)
  assert.throws(() => digestForCid('QmYwAPJzv5CZsnAzt8auVZRnGiRA6pDPnScT7FDAz94mQr'), /raw CIDv1/)
  assert.throws(() => encodeManifest({ ...topic, kind: 'proposal' }), /exact topic/)
  assert.throws(() => encodeManifest({ ...topic, description: 'x'.repeat(MAX_MANIFEST_BYTES) }), /64 KiB/)
  assert.throws(() => decodeManifest(new Uint8Array([255])))
})

test('a parameter manifest needs one selector and a bounded set of distinct ABI words', () => {
  const word = toHex(255, { size: 32 })
  const signature = 'setLimit(uint256)'
  const action: NonNullable<Manifest['action']> = { topic: zeroHash, destination: zeroAddress,
    data: toFunctionSelector(signature), values: [zeroHash, word], signature }
  const proposal: Manifest = { ...topic, kind: 'proposal', action }
  assert.deepEqual(decodeManifest(encodeManifest(proposal)), proposal)
  const legacyAction = { ...action }
  delete legacyAction.signature
  const legacyProposal = { ...proposal, action: legacyAction }
  assert.deepEqual(decodeManifest(new TextEncoder().encode(JSON.stringify(legacyProposal))), legacyProposal)
  assert.throws(() => encodeManifest(legacyProposal), /requires a function signature/)
  for (const values of [[], [word], [word, word.replace('ff', 'FF')], [zeroHash, '0x01'], null,
    Array.from({ length: 9 }, (_, i) => toHex(i, { size: 32 }))]) {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...proposal, action: { ...action, values } }))
    assert.throws(() => decodeManifest(bytes), /parameter proposal/)
  }
  assert.throws(() => encodeManifest({ ...proposal, action: { ...action, data: '0x' } }), /parameter proposal/)
  assert.throws(() => encodeManifest({ ...proposal, action: { ...action, signature: 'setLimit()' } }), /function signature/)
  assert.throws(() => encodeManifest({ ...proposal, action: { ...action, signature: 'setLimit(uint256,bool)' } }), /function signature/)
  assert.throws(() => encodeManifest({ ...proposal, action: { ...action, signature: 'setLimit(uint256[])' } }), /function signature/)
  assert.throws(() => encodeManifest({ ...proposal, action: { ...action, signature: 'setLimit(uint8)' } }), /parameter proposal/)
  const collidingSignature = 'collate_propagate_storage(bytes16)'
  const selector = toFunctionSelector('burn(uint256)')
  assert.equal(toFunctionSelector(collidingSignature), selector)
  const claim = { ...action, data: selector, signature: collidingSignature }
  assert.deepEqual(decodeManifest(encodeManifest({ ...proposal, action: claim })).action, claim)
})

test('reader skips a corrupt gateway; CID import works without a publisher', async t => {
  const bad = createServer((_req, res) => res.end('{}'))
  const good = createServer((req, res) => {
    assert.equal(req.url, '/ipfs/' + cid + '?format=raw')
    res.end(encoded)
  })
  t.after(() => { bad.close(); good.close() })
  const broken = await listen(bad)
  const store = createManifestStore({ gateways: [broken, await listen(good)] })
  assert.deepEqual(await store.importCid(cid), { manifest: topic, cid, digest })
  await assert.rejects(createManifestStore({ gateways: [broken] }).read(digest), /different manifest digest/)
  await assert.rejects(store.publish(topic), /No publishing service/)
})

test('operator rejects unrelated routes, origins, malformed documents and oversized requests and limits uploads', async t => {
  const server = createPublisher({ ...publisherConfig({}), perIpPerMinute: 2 })
  t.after(() => server.close())
  const base = await listen(server)
  const publish = (body: string, origin = 'http://localhost:5173') => fetch(base + '/manifests', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin }, body })
  assert.equal((await fetch(base + '/api/v0/shutdown', { method: 'POST' })).status, 404)
  assert.equal((await publish('{}', 'http://arbitrary.invalid')).status, 403)
  assert.equal((await publish('{}')).status, 400)
  assert.equal((await publish('x'.repeat(MAX_MANIFEST_BYTES + 1))).status, 413)
  assert.equal((await publish('{}')).status, 429)
})

test('operator verifies pin and block bytes independently of the returned CID', async t => {
  let mode = 'missing'
  const rpc = createServer((req, res) => {
    if (req.url?.startsWith('/api/v0/block/put')) res.end(JSON.stringify({ Key: cid }))
    else if (req.url?.startsWith('/api/v0/pin/ls')) res.end(JSON.stringify({ Keys: mode === 'missing' ? {} : { [cid]: { Type: 'recursive' } } }))
    else res.end('incorrect bytes')
  })
  const server = createPublisher({ ...publisherConfig({}), kuboRpc: await listen(rpc) })
  t.after(() => { rpc.close(); server.close() })
  const publishUrl = (await listen(server)) + '/manifests'
  const publish = () => fetch(publishUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: encoded })
  assert.equal((await publish()).status, 502)
  mode = 'corrupt'
  assert.equal((await publish()).status, 502)
})

test('Kubo pins a manifest; a fresh client reads it by CID after repository garbage collection',
  { skip: !process.env.KUBO_BINARY && 'Set KUBO_BINARY to run the isolated Kubo integration.', timeout: 65_000 }, async t => {
  const kubo = await startKubo(process.env.KUBO_BINARY!)
  t.after(() => kubo.close())
  const server = createPublisher({ ...publisherConfig({}), kuboRpc: kubo.kuboRpc })
  t.after(() => server.close())
  const publishUrl = (await listen(server)) + '/manifests'
  const store = createManifestStore({ gateways: [kubo.gateway], publishUrl })
  assert.deepEqual(await store.publish(topic), { cid, digest })
  const gc = await fetch(kubo.kuboRpc + '/api/v0/repo/gc', { method: 'POST' })
  assert.equal(gc.status, 200)
  await gc.text()
  const reader = createManifestStore({ gateways: [kubo.gateway] })
  assert.deepEqual(await reader.importCid(cid), { cid, digest, manifest: topic })
})
