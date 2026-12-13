import { CID } from 'multiformats/cid'
import * as raw from 'multiformats/codecs/raw'
import * as multihash from 'multiformats/hashes/digest'
import { bytesToHex, hexToBytes, sha256, type Hex } from 'viem'
import { parseParameterSignature } from './parameterSignature.ts'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface Manifest {
  version: 1
  kind: 'democracy' | 'topic' | 'proposal'
  chainId: number
  title: string
  description: string
  context?: Record<string, JsonValue>
  action?: { topic: Hex; destination: Hex; data: Hex; values?: Hex[]; signature?: string }
}

export const MAX_MANIFEST_BYTES = 64 * 1024
export const MAX_PARAMETER_CHOICES = 8
const sha256Code = 0x12
const bytes32 = /^0x[0-9a-fA-F]{64}$/
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function cidForDigest(digest: Hex): string {
  if (!bytes32.test(digest)) throw new Error('Expected a 32-byte SHA-256 digest.')
  return CID.createV1(raw.code, multihash.create(sha256Code, hexToBytes(digest))).toString()
}

export function digestForCid(value: string): Hex {
  const cid = CID.parse(value)
  if (cid.version !== 1 || cid.code !== raw.code || cid.multihash.code !== sha256Code || cid.multihash.size !== 32)
    throw new Error('Expected a raw CIDv1 with a SHA-256 multihash.')
  return bytesToHex(cid.multihash.digest)
}

function isJson(value: unknown, depth = 0): boolean {
  if (depth > 16) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(item => isJson(item, depth + 1))
  return isObject(value) && Object.values(value).every(item => isJson(item, depth + 1))
}

function validate(value: unknown, { allowLegacyParameter = false } = {}): asserts value is Manifest {
  if (!isObject(value) || value.version !== 1 || !['democracy','topic','proposal'].includes(String(value.kind)))
    throw new Error('Unsupported governance manifest kind or version.')
  if (typeof value.chainId !== 'number' || !Number.isSafeInteger(value.chainId) || value.chainId < 1)
    throw new Error('A positive numeric chain ID is required.')
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160)
    throw new Error('The title must contain 1 to 160 characters.')
  if (typeof value.description !== 'string') throw new Error('A description string is required.')
  if (value.context !== undefined && (!isObject(value.context) || !isJson(value.context)))
    throw new Error('Invalid manifest context.')
  if (value.kind === 'proposal') {
    const a = value.action
    if (!isObject(a) || typeof a.topic !== 'string' || !bytes32.test(a.topic) ||
        typeof a.destination !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(a.destination) ||
        typeof a.data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(a.data))
      throw new Error('The proposal requires its exact topic, destination and calldata.')
    if (a.values !== undefined) {
      let signatureSelector: Hex | undefined
      if (a.signature === undefined) {
        if (!allowLegacyParameter) throw new Error('A new parameter manifest requires a function signature.')
      } else {
        signatureSelector = parseParameterSignature(typeof a.signature === 'string' ? a.signature : '').selector
      }
      if (a.data.length !== 10 || !Array.isArray(a.values) || a.values.length < 2 ||
          a.values.length > MAX_PARAMETER_CHOICES ||
          !a.values.every(v => typeof v === 'string' && bytes32.test(v)) ||
          new Set(a.values.map(v => v.toLowerCase())).size !== a.values.length ||
          signatureSelector !== undefined && signatureSelector.toLowerCase() !== a.data.toLowerCase())
        throw new Error('A parameter proposal requires a selector and 2 to 8 distinct 32-byte values.')
    } else if (a.signature !== undefined) throw new Error('Only a parameter proposal can declare a function signature.')
  } else if (value.action !== undefined) throw new Error('Only proposals can declare executable actions.')
  const fields = ['version','kind','chainId','title','description','context','action']
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error('Unrecognized manifest field.')
}

export function encodeManifest(manifest: Manifest): Uint8Array<ArrayBuffer> {
  validate(manifest)
  const json = JSON.stringify(manifest, (_, value: unknown) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  const data = encoder.encode(json)
  if (data.length > MAX_MANIFEST_BYTES) throw new Error('Manifest exceeds 64 KiB.')
  return data
}

export function decodeManifest(data: Uint8Array): Manifest {
  if (data.length > MAX_MANIFEST_BYTES) throw new Error('Manifest exceeds 64 KiB.')
  const value: unknown = JSON.parse(decoder.decode(data))
  validate(value, { allowLegacyParameter: true })
  return value
}

export async function readBounded(response: Response, limit = MAX_MANIFEST_BYTES): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`Service returned HTTP ${response.status}.`)
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return bytes.slice(0, length)
      if (length + value.length > limit) {
        await reader.cancel()
        throw new Error('Response exceeds the size limit.')
      }
      bytes.set(value, length)
      length += value.length
    }
  } finally { reader.releaseLock() }
}

export interface ContentBackend {
  put(bytes: Uint8Array<ArrayBuffer>, digest: Hex): Promise<void>
  get(digest: Hex): Promise<Uint8Array<ArrayBuffer>>
}

export function manifestStore(backend: ContentBackend) {
  async function read(digest: Hex): Promise<Manifest> {
    const bytes = await backend.get(digest)
    if (sha256(bytes) !== digest.toLowerCase()) throw new Error('Manifest digest mismatch.')
    return decodeManifest(bytes)
  }
  return {
    read,
    async publish(manifest: Manifest) {
      const bytes = encodeManifest(manifest)
      const digest = sha256(bytes)
      await backend.put(bytes, digest)
      // Confirm retrieval by the same path other readers will use before signing.
      await read(digest)
      return { digest, cid: cidForDigest(digest) }
    },
    async importCid(cid: string) {
      const digest = digestForCid(cid.trim())
      return { cid: cidForDigest(digest), digest, manifest: await read(digest) }
    }
  }
}

export interface StorageConfig { gateways: string[]; publishUrl?: string }

export function createManifestStore({ gateways, publishUrl }: StorageConfig) {
  return manifestStore({
    async put(bytes, digest) {
      if (!publishUrl) throw new Error('No publishing service configured. Import a pinned CID.')
      const response = await fetch(publishUrl, { method: 'POST', credentials: 'omit',
        headers: { 'Content-Type': 'application/json' }, body: bytes, signal: AbortSignal.timeout(30_000) })
      const receipt = JSON.parse(decoder.decode(await readBounded(response, 1024)))
      if (receipt.digest !== digest || receipt.cid !== cidForDigest(digest))
        throw new Error('The publishing service returned a different manifest.')
    },
    async get(digest) {
      const cid = cidForDigest(digest)
      let lastError: unknown
      for (const gateway of gateways) {
        try {
          const base = gateway.replace(/\/+$/, '')
          const response = await fetch(`${base}/ipfs/${cid}?format=raw`, { credentials: 'omit',
            headers: { Accept: 'application/vnd.ipld.raw' }, signal: AbortSignal.timeout(8000) })
          const bytes = await readBounded(response)
          if (sha256(bytes) !== digest.toLowerCase()) throw new Error('Gateway returned a different manifest digest.')
          return bytes
        } catch (error) { lastError = error }
      }
      throw new Error(`Could not verify the manifest at the configured gateways. ${lastError instanceof Error ? lastError.message : ''}`.trim())
    }
  })
}

export type ManifestStore = ReturnType<typeof manifestStore>
