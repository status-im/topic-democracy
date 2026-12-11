import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Hex } from 'viem';
import { privateBatchId, privateRelayId, readPrivateBatch, readPrivateEnvelope } from '../utils/privateEnvelope.ts';
import { readBallotFile } from '../app/actions-ui/ballotFiles.ts';
import { relayConfig, type RelayConfig } from './config.ts';
import { createPublisher, RelayTrackError } from './publisher.ts';
import { ballotId, QueueFullError, RelayStore } from './store.ts';

const maxBytes = 512 * 1024;
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readBody(req: IncomingMessage) {
  if (Number(req.headers['content-length']) > maxBytes) throw new HttpError(413, 'Ballot file exceeds 512 KiB.');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Ballot file exceeds 512 KiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

export function relayServer(config: RelayConfig, store: RelayStore, publisher: Awaited<ReturnType<typeof createPublisher>>) {
  const allowed = new Set(config.tracks);
  const requests = new Map<string, number>();
  let windowEnd = 0, total = 0, active = 0;
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    try {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!config.origins.includes(origin)) throw new HttpError(403, 'Origin is not allowed.');
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
      const endpoint = /^(\/ballots|\/v1\/private-ballots|\/v1\/private-batches)(?:\/(0x[\da-fA-F]{64}))?$/.exec(req.url ?? '');
      const id = endpoint?.[2]?.toLowerCase() as Hex | undefined;
      const encrypted = endpoint?.[1] === '/v1/private-ballots';
      const aggregate = endpoint?.[1] === '/v1/private-batches';
      if (!endpoint) throw new HttpError(404, 'Unknown endpoint.');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': id ? 'GET' : 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }).end();
        return;
      }
      if (id && req.method === 'GET') {
        const status = store.status(id);
        if (!status) throw new HttpError(404, 'Unknown ballot.');
        res.end(JSON.stringify(status));
        return;
      }
      if (id || req.method !== 'POST') {
        res.setHeader('Allow', id ? 'GET, OPTIONS' : 'POST, OPTIONS');
        throw new HttpError(405, 'Unsupported method for this endpoint.');
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new HttpError(415, 'Expected a portable ballot file as application/json.');
      }
      if (Date.now() >= windowEnd) {
        requests.clear(); total = 0; windowEnd = Date.now() + 60_000;
      }
      const ip = req.socket.remoteAddress ?? '';
      const used = requests.get(ip) ?? 0;
      if (active >= 8 || total >= config.totalPerMinute || used >= config.perIpPerMinute) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowEnd - Date.now()) / 1000))));
        throw new HttpError(429, 'Request capacity reached. Retry later.');
      }
      requests.set(ip, used + 1); ++total; ++active;
      try {
        const body = await readBody(req);
        let data;
        try { data = JSON.parse(body); } catch { throw new HttpError(400, 'Invalid JSON.'); }
        const proposal = aggregate ? data?.track : data?.proposal;
        if (typeof proposal !== 'string' || !isAddress(proposal)) throw new HttpError(400, 'Invalid proposal track address.');
        if (data.chainId !== config.chainId) throw new HttpError(400, 'Ballot belongs to another chain.');
        const track = getAddress(proposal);
        if (!allowed.has(track)) throw new HttpError(403, 'This relayer does not sponsor this track.');
        if (aggregate) {
          let batch;
          try { batch = readPrivateBatch(data); } catch { throw new HttpError(400, 'Invalid encrypted batch format.'); }
          const id = privateBatchId(config.chainId, track, batch.envelopes);
          if (!store.status(id)) {
            await publisher.checkTrack(track, batch);
            store.enqueueEncryptedBatch(config.chainId, track, batch.envelopes, batch.seal, config.queueLimit, config.trackLimit);
          }
          res.writeHead(202).end(JSON.stringify({ ids: [id] }));
          return;
        }
        if (encrypted) {
          let file;
          try { file = readPrivateEnvelope(data); }
          catch { throw new HttpError(400, 'Invalid private ballot format.'); }
          const id = privateRelayId(config.chainId, track, file.envelope);
          if (!store.status(id)) {
            await publisher.checkTrack(track, file);
            store.enqueueEncrypted(config.chainId, track, file.envelope, file.seal, config.queueLimit, config.trackLimit);
          }
          res.writeHead(202).end(JSON.stringify({ ids: [id] }));
          return;
        }
        let ballots;
        try { ballots = await readBallotFile(body, config.chainId, track); }
        catch { throw new HttpError(400, 'Invalid portable ballot or signature for this track.'); }
        const ids = ballots.votes.map(v => ballotId(config.chainId, track, v));
        if (!ids.every(id => store.status(id))) {
          await publisher.checkTrack(track);
          store.enqueue(config.chainId, track, ballots.votes, config.queueLimit, config.trackLimit);
        }
        res.writeHead(202).end(JSON.stringify({ ids }));
      } finally { --active; }
    } catch (error) {
      let status = 503, message = 'Relayer unavailable. Retry later.';
      if (error instanceof HttpError) { status = error.status; message = error.message; }
      else if (error instanceof QueueFullError) { status = 429; message = error.message; }
      else if (error instanceof RelayTrackError) { status = error.code === 'invalid_proof' ? 400 : error.code === 'not_allowed' ? 403 : 409; message = error.message; }
      if (!res.destroyed) {
        // Discard the remaining upload without buffering it. Closing a socket with unread
        // request bytes can reset it before the client receives the 413 response.
        if (status === 413) req.resume();
        else res.setHeader('Connection', 'close');
        res.writeHead(status).end(JSON.stringify({ error: message }));
      }
    }
  });
  return server;
}

export async function startRelayer(config: RelayConfig) {
  if (config.database !== ':memory:') await mkdir(dirname(config.database), { recursive: true });
  const store = new RelayStore(config.database);
  try {
    const publisher = await createPublisher(config, store);
    const server = relayServer(config, store, publisher);
    const listening = once(server, 'listening');
    server.listen(config.port, config.host);
    await listening;
    let running: Promise<void> | undefined;
    let lastFailure = '';
    function poll() {
      if (running) return;
      running = publisher.tick().then(() => { lastFailure = ''; }, (error: unknown) => {
        // Provider errors may include credentials in RPC URLs. Only log the class of failure.
        const name = error instanceof Error ? error.name : 'Error';
        if (name !== lastFailure) console.error(`Ballot publication delayed (${name}). Check the chain RPC, sponsor balance and fee limits.`);
        lastFailure = name;
      }).finally(() => { running = undefined; });
    }
    const timer = setInterval(poll, config.pollMs);
    poll();
    async function close() {
      clearInterval(timer);
      await Promise.all([running, new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))]);
      store.close();
    }
    return { server, address: publisher.address, close };
  } catch (error) { store.close(); throw error; }
}

if (import.meta.main) {
  try {
    const config = relayConfig();
    const relay = await startRelayer(config);
    const listener = relay.server.address();
    console.log(`Ballot relayer listening on ${config.host}:${typeof listener === 'object' && listener ? listener.port : config.port}, chain ${config.chainId}, sponsor ${relay.address}.`);
    let stopping = false;
    async function stop() {
      if (stopping) return;
      stopping = true;
      await relay.close();
    }
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch (error) {
    // Never print private key input or RPC URLs from nested transport errors.
    const message = error instanceof Error && error.constructor === Error && /^(Set RELAYER_|Invalid RELAYER_|Expected an HTTP|RELAYER_ORIGINS)/.test(error.message)
      ? error.message : 'Could not start relayer. Check the chain, signer, database and listener settings.';
    console.error(message);
    process.exitCode = 1;
  }
}
