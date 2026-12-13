import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export function localAdmission(witness: string, receiptPath?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const args = ['admission', 'prove'];
    if (receiptPath) args.push(receiptPath);
    const child = execFile(process.env.TOPIC_PRIVATE_PROVER || 'private-prover', args,
      { windowsHide: true, maxBuffer: 1024 * 1024,
        env: { ...process.env, RISC0_PROVER: 'local', RISC0_DEV_MODE: '0', BONSAI_API_KEY: '', BONSAI_API_URL: '' } },
      (error, stdout) => {
        if (error) return reject(Error('The local prover failed. Check the binary, image and local proving setup.'));
        try { resolve(JSON.parse(stdout)); } catch { reject(Error('Invalid local prover output.')); }
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(witness);
  });
}

/** Serve a single voter-authorized proof, then drop the witness and close the listener. */
export async function startPrivateWalletProver(origin: string, prove = localAdmission) {
  const allowed = new URL(origin);
  if (origin !== allowed.origin || (allowed.protocol !== 'https:' &&
      !(allowed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(allowed.hostname)))) {
    throw Error('Specify the exact HTTPS dashboard origin or its local development origin.');
  }
  const token = randomBytes(32).toString('hex');
  let used = false;
  let host: string;
  const server = createServer(async (req, res) => {
    if (req.headers.host !== host || req.url !== '/admission' || req.headers.origin !== origin) {
      res.writeHead(403).end(); return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Private-Network': 'true', 'Vary': 'Origin' }).end(); return;
    }
    const authorization = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + token);
    if (req.method !== 'POST' || authorization.length !== expected.length || !timingSafeEqual(authorization, expected) ||
        req.headers['content-type'] !== 'application/json') { res.writeHead(403).end(); return; }
    if (used) { res.writeHead(409).end(); return; }
    used = true;
    try {
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const output = await prove(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(output));
    } catch {
      res.writeHead(422).end('Local proof generation failed.');
    } finally { server.close(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, pairing: 'http://' + host + '/admission#' + token };
}

if (import.meta.main) {
  const [origin, option, receiptPath, ...extra] = process.argv.slice(2);
  if (!origin || (option !== undefined && (option !== '--receipt' || !receiptPath)) || extra.length) {
    throw Error('Usage: node scripts/private-wallet-prover.ts DASHBOARD_ORIGIN [--receipt NEW_FILE.r0]');
  }
  const { pairing } = await startPrivateWalletProver(origin, witness => localAdmission(witness, receiptPath));
  console.log('Paste this one-use connection into your dashboard. Keep it private.\n' + pairing);
}
