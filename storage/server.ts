import { createServer, type IncomingMessage } from 'node:http'
import { sha256 } from 'viem'
import { cidForDigest, decodeManifest, MAX_MANIFEST_BYTES, readBounded } from './manifest.ts'

export interface PublisherConfig {
  kuboRpc: string
  origins: string[]
  perIpPerMinute: number
  totalPerMinute: number
}

export function publisherConfig(env = process.env): PublisherConfig {
  function limit(key: string, fallback: number) {
    const value = Number(env[key] ?? fallback)
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${key}.`)
    return value
  }
  return {
    kuboRpc: env.KUBO_RPC ?? 'http://127.0.0.1:5001',
    origins: (env.PUBLISH_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',').map(origin => new URL(origin.trim()).origin),
    perIpPerMinute: limit('PUBLISH_PER_IP', 12),
    totalPerMinute: limit('PUBLISH_TOTAL', 120)
  }
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

async function bodyBytes(request: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers['content-length']) > MAX_MANIFEST_BYTES)
    throw new HttpError(413, 'Manifest exceeds 64 KiB.')
  const result = new Uint8Array(MAX_MANIFEST_BYTES)
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (length + chunk.length > result.length) throw new HttpError(413, 'Manifest exceeds 64 KiB.')
    result.set(chunk, length)
    length += chunk.length
  }
  return result.slice(0, length)
}

// Only this adapter can call Kubo. The browser cannot select its RPC method, URL or arguments.
async function pinManifest(kuboRpc: string, bytes: Uint8Array<ArrayBuffer>) {
  const digest = sha256(bytes)
  const cid = cidForDigest(digest)
  const file = new FormData()
  file.set('file', new Blob([bytes]), 'manifest.json')
  const signal = AbortSignal.timeout(20_000)
  async function rpc(command: string, body?: FormData, limit?: number) {
    return readBounded(await fetch(new URL('/api/v0/' + command, kuboRpc),
      { method: 'POST', body, signal, redirect: 'error' }), limit)
  }
  const result = await rpc('block/put?cid-codec=raw&mhtype=sha2-256&pin=true', file, 2048)
  if (JSON.parse(new TextDecoder().decode(result)).Key !== cid) throw new Error('Unexpected Kubo CID.')
  // Check that the pin exists and Kubo can actually retrieve the original bytes.
  const pin = JSON.parse(new TextDecoder().decode(await rpc('pin/ls?arg=' + cid, undefined, 2048)))
  if (!['direct', 'recursive'].includes(pin.Keys?.[cid]?.Type)) throw new Error('Missing pin.')
  if (sha256(await rpc('block/get?arg=' + cid)) !== digest) throw new Error('Pin readback failed.')
  return { digest, cid }
}

export function createPublisher(config: PublisherConfig) {
  const clients = new Map<string, number>()
  let total = 0
  let resetAt = 0
  let ongoing = 0
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.url !== '/manifests') throw new HttpError(404, 'Unknown endpoint.')
      res.setHeader('Vary', 'Origin')
      const origin = req.headers.origin
      if (origin !== undefined) {
        if (!config.origins.includes(origin)) throw new HttpError(403, 'Origin is not allowed.')
        res.setHeader('Access-Control-Allow-Origin', origin)
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }).end()
        return
      }
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST to publish.')
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
        throw new HttpError(415, 'Expected application/json.')
      if (Date.now() >= resetAt) {
        clients.clear()
        total = 0
        resetAt = Date.now() + 60_000
      }
      // Do not trust forwarded IP headers supplied by callers.
      const ip = req.socket.remoteAddress ?? 'unknown'
      const used = clients.get(ip) ?? 0
      if (used >= config.perIpPerMinute || total >= config.totalPerMinute || ongoing >= 8) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))))
        throw new HttpError(429, 'Publishing capacity reached. Retry later.')
      }
      total++
      clients.set(ip, used + 1)
      ongoing++
      try {
        const bytes = await bodyBytes(req)
        try { decodeManifest(bytes) }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid manifest.') }
        const receipt = await pinManifest(config.kuboRpc, bytes)
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(receipt))
      } finally { ongoing-- }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502
      const message = error instanceof HttpError ? error.message : 'Could not verify a durable pin on the storage node.'
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify({ error: message }))
    }
  })
  return server
}

if (import.meta.main) {
  const host = process.env.PUBLISH_HOST ?? '127.0.0.1'
  const port = Number(process.env.PUBLISH_PORT ?? 8787)
  createPublisher(publisherConfig()).listen(port, host, () => console.log(`Publishing manifests on http://${host}:${port}/manifests`))
}
