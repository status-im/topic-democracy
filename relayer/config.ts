import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { batchLimit } from '../app/actions-ui/ballotFiles.ts';

export function relayConfig(env: NodeJS.ProcessEnv = process.env) {
  function integer(key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const raw = env[key];
    const n = raw === undefined ? fallback : Number(raw);
    if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isSafeInteger(n) || n < min || n > max) {
      throw Error(`Invalid ${key}.`);
    }
    return n;
  }
  let rpc: URL;
  try { rpc = new URL(env.RELAYER_RPC_URL ?? 'http://127.0.0.1:8545'); }
  catch { throw Error('Invalid RELAYER_RPC_URL.'); }
  if (!['http:', 'https:'].includes(rpc.protocol)) throw Error('Expected an HTTP(S) RELAYER_RPC_URL.');
  const privateKey = env.RELAYER_PRIVATE_KEY;
  if (!privateKey || !/^0x[\da-f]{64}$/i.test(privateKey)) throw Error('Set RELAYER_PRIVATE_KEY to a dedicated sponsor key.');
  const trackList = env.RELAYER_TRACKS?.trim();
  const tracks = trackList ? trackList.split(',').map(s => s.trim()) : [];
  if (trackList === undefined || tracks.some(t => !isAddress(t) || t === zeroAddress)) {
    throw Error('Set RELAYER_TRACKS to comma-separated packed approval or veto track addresses.');
  }
  const database = env.RELAYER_DB ?? '.relayer/ballots.sqlite';
  if (!database.trim() || database === ':memory:') throw Error('Set RELAYER_DB to a persistent database file.');
  const origins = (env.RELAYER_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173').split(',')
    .map(s => s.trim()).filter(Boolean).map(s => {
      const u = new URL(s);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
        throw Error('RELAYER_ORIGINS must contain browser origins.');
      }
      return u.origin;
    });
  return {
    rpcUrl: rpc.href, chainId: integer('RELAYER_CHAIN_ID', 31337), privateKey: privateKey as Hex,
    tracks: [...new Set(tracks.map(t => getAddress(t)))], origins,
    host: env.RELAYER_HOST ?? '127.0.0.1', port: integer('RELAYER_PORT', 8788, 0, 65535),
    database,
    batchSize: integer('RELAYER_BATCH_SIZE', batchLimit, 1, batchLimit),
    maxFeePerGas: BigInt(integer('RELAYER_MAX_FEE_WEI', 10_000_000_000)),
    maxGas: BigInt(integer('RELAYER_MAX_GAS', 3_000_000, 21_000)),
    confirmations: integer('RELAYER_CONFIRMATIONS', 1),
    pollMs: integer('RELAYER_POLL_MS', 1_500, 50, 2_147_483_647),
    queueLimit: integer('RELAYER_QUEUE_LIMIT', 4096), trackLimit: integer('RELAYER_TRACK_LIMIT', 10_000),
    perIpPerMinute: integer('RELAYER_REQUESTS_PER_IP', 30), totalPerMinute: integer('RELAYER_REQUESTS_TOTAL', 300)
  };
}

export type RelayConfig = ReturnType<typeof relayConfig>;
