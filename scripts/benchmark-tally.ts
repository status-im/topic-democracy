import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { concatHex, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { allocateWeight, key, replayInbox, type InboxEntry } from '../utils/referenceTally.ts';
import { ballot } from '../utils/signedVote.ts';

// Reproducible public fixture keys; each signature in the generated corpus is a real EIP-712 ballot.
const nSigners = Number(process.argv[2] ?? '256');
if (!Number.isSafeInteger(nSigners) || nSigners < 4 || nSigners > 1_000_000) throw Error('Use 4 to 1000000 distinct signers');
const sizes = process.argv[3] ? process.argv[3].split(',').map(Number) : [10_000, 100_000, 1_000_000];
if (sizes.some(n => !Number.isSafeInteger(n) || n < 4 || n > 1_000_000)) throw Error('Use comma-separated record counts from 4 to 1000000');
const track = toHex(10n ** 22n, { size: 20 }), chainId = 31337;
const records: Hex[] = [], voters: Address[] = [];
for (let i = 0; i < nSigners; ++i) {
  const signer = privateKeyToAccount(toHex(i + 1, { size: 32 }));
  const choice = i % 2 ? 1 : 2;
  records.push(concatHex([toHex(choice, { size: 1 }), await signer.signTypedData(ballot(chainId, track, choice))]));
  voters.push(key(signer.address));
}
const addr = (i: number) => toHex(10n ** 30n + BigInt(i), { size: 20 });
console.log(JSON.stringify({ node: process.version, cpu: cpus()[0].model, signers: nSigners, batchRecords: 512 }));
for (const n of sizes) {
  const inbox: InboxEntry[] = [];
  for (let i = 0; i < n; i += 512) {
    const row = Array.from({ length: Math.min(512, n - i) }, (_, j) => records[(i + j) % records.length]);
    inbox.push({ batch: concatHex(row) });
  }
  const started = performance.now(), beforeCpu = process.cpuUsage();
  const { count, choices } = await replayInbox(chainId, track, inbox);
  assert.equal(count, BigInt(n));
  assert.equal(choices.size, Math.min(n, nSigners));
  const replayMs = Math.round(performance.now() - started), cpu = process.cpuUsage(beforeCpu);
  for (const [holders, intermediates] of [[1000, 100], [10000, 100], [10000, 20000]]) {
    const weights = new Map<Address, bigint>(), edges = new Map<Address, Address>();
    for (let i = 0; i < holders; ++i) {
      weights.set(addr(i), 1n);
      edges.set(addr(i), i % 4 === 0 ? voters[i % choices.size] : addr(holders + (i % intermediates)));
    }
    for (let i = 0; i < intermediates; ++i) edges.set(addr(holders + i), i + 1 < intermediates ? addr(holders + i + 1) : voters[0]);
    const graphStart = performance.now(), graphCpuStart = process.cpuUsage();
    const totals = allocateWeight(weights, edges, choices, BigInt(holders));
    const graphMs = Math.round(performance.now() - graphStart), graphCpu = process.cpuUsage(graphCpuStart);
    assert.equal(totals.approve + totals.reject, BigInt(holders));
    console.log(JSON.stringify({ records: n, bytes: n * 66, distinctSigners: choices.size, holders, intermediates,
      replayMs, replayCpuMs: Math.round((cpu.user + cpu.system) / 1000), graphMs,
      graphCpuMs: Math.round((graphCpu.user + graphCpu.system) / 1000), processPeakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
  }
}
