// After forge build and a release-image host build, run TOPIC_PROVER=/path/to/topic-prover node scripts/benchmark-guest.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { concatHex, createPublicClient, getContract, http, parseAbi, parseEventLogs, sha256, toHex, zeroAddress, zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startProofChain } from '../test/integration/proofChain.ts';
import { ballot } from '../utils/signedVote.ts';
import { exportElection } from './export-election.ts';

const run = promisify(execFile);
const binary = process.env.TOPIC_PROVER ?? 'topic-prover';
const factoryAbi = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns (address)',
  'event InstanceCreated(address instance)']);
const trackAbi = parseAbi(['function submitBallots(bytes)', 'function pinSnapshot()',
  'function journalDigest(uint256[6]) view returns (bytes32)']);
const seconds = (start: number) => Number(((performance.now() - start) / 1000).toFixed(3));
const signer = (i: number) => privateKeyToAccount(toHex(i + 1, { size: 32 }));

for (const n of [1, 32, 512]) test(`execute ${n} unique signed ballots`, async t => {
  const { client, rpcUrl, deploy, mined, mineTo } = await startProofChain(t);
  const rpc = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  const [payer, firstHolder, secondHolder, intermediary] = await client.getAddresses();
  const seeding = performance.now();
  const token = getContract({ client, address: await deploy('MiniMeToken', [zeroAddress, zeroAddress, 0n, 'Benchmark', 0, 'B', true]),
    abi: parseAbi(['function generateTokens(address,uint256) returns (bool)']) });
  const graph = getContract({ client, address: await deploy('Delegation'), abi: parseAbi(['function delegate(address)']) });
  const signers = Array.from({ length: n }, (_, i) => signer(i));
  assert.equal(new Set(signers.map(s => s.address)).size, n);
  // Each signer owns one unit. External holders delegate 11 units directly and 7 through an intermediary.
  // The next block can require a fresh supply checkpoint beyond the latest-block gas estimate.
  const mint = { account: payer, gas: 250_000n };
  for (const account of signers) await mined(token.write.generateTokens([account.address, 1n], mint));
  await mined(token.write.generateTokens([firstHolder, 11n], mint));
  await mined(token.write.generateTokens([secondHolder, 7n], mint));
  await mined(graph.write.delegate([signers[0].address], { account: firstHolder }));
  await mined(graph.write.delegate([intermediary], { account: secondHolder }));
  await mined(graph.write.delegate([signer(1).address], { account: intermediary }));
  const factory = getContract({ client, address: await deploy('PackedProposalFactory', [token.address, zeroAddress, zeroHash]), abi: factoryAbi });
  const start = await client.getBlockNumber() + 3n;
  const creation = await mined(factory.write.createProposal([token.address, graph.address, zeroHash, 4n, start, 5n, 2], { account: payer }));
  const [{ args: { instance } }] = parseEventLogs({ logs: creation.logs, abi: factoryAbi, eventName: 'InstanceCreated' });
  const track = getContract({ client, address: instance, abi: trackAbi });
  await mineTo(start);
  const seedingSeconds = seconds(seeding);

  const signing = performance.now();
  const records = await Promise.all(signers.map(async (account, i) => {
    const choice = i % 2 === 0 ? 2 : 1;
    return concatHex([toHex(choice, { size: 1 }), await account.signTypedData(ballot(31337, instance, choice))]);
  }));
  const signingSeconds = seconds(signing);
  const publishing = performance.now();
  const publication = await mined(track.write.submitBallots([concatHex(records)], { account: payer }));
  const publicationSeconds = seconds(publishing);
  await mineTo(start + 6n);
  await mined(track.write.pinSnapshot({ account: payer }));

  const directory = await mkdtemp(join(tmpdir(), 'topic-guest-benchmark-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'election.json'), output = join(directory, 'journal.json');
  const exporting = performance.now();
  const { election, report } = await exportElection(rpc, instance);
  await writeFile(input, JSON.stringify(election));
  const exportSeconds = seconds(exporting);
  // Expected weights follow directly from the credited units and the two fixed delegation paths.
  const expected = [BigInt(Math.ceil(n / 2)) + 11n,
    BigInt(Math.floor(n / 2)) + (n > 1 ? 7n : 0n), 0n, 0n, n === 1 ? 7n : 0n, BigInt(n) + 18n] as const;
  assert.equal(report.count, BigInt(n));
  assert.equal(report.voters, n);
  assert.equal(report.eligibleHolders, n + 2);
  assert.deepEqual([report.approve, report.reject, report.conflict, report.blank, report.unrepresented, report.eligibleWeight], expected);

  const running = performance.now();
  const { stderr } = await run(binary, ['execute', rpcUrl, input, output], { maxBuffer: 16 * 1024 * 1024 });
  const hostSeconds = seconds(running);
  const preflight = /^Historical state preflight: (.+)$/m.exec(stderr);
  const execution = /^Guest execution: ([^,]+), (\d+) user cycles, (\d+) segments$/m.exec(stderr);
  assert.ok(preflight && execution, 'Use a topic-prover build that reports preflight, execution time and user cycles');
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(result.totals.map(BigInt), expected);
  assert.equal(result.seal, null);
  assert.equal(sha256(result.journal), report.journalDigest);
  assert.equal(sha256(result.journal), await track.read.journalDigest([expected]));
  console.log(JSON.stringify({ records: n, holders: report.eligibleHolders, edgesRead: report.nodes,
    seedingSeconds, signingSeconds, publicationSeconds, publicationGas: String(publication.gasUsed),
    exportSeconds, historicalPreflight: preflight[1], guestExecution: execution[1], userCycles: Number(execution[2]),
    segments: Number(execution[3]), hostSeconds, totals: result.totals, journalDigest: report.journalDigest,
    imageId: result.imageId, cpu: cpus()[0].model, hardfork: 'cancun' }));
});
