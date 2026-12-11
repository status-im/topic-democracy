import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getContract, parseAbi, parseEventLogs, sha256, toHex, zeroHash, type Hex } from 'viem';
import { privateCommand } from '../../app/actions-ui/privateInbox.ts';
import { startProofChain } from '../../test/integration/proofChain.ts';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';

function prove(args: string[], witness?: unknown) {
  return new Promise<string>((resolve, reject) => {
    const binary = process.env.TOPIC_PRIVATE_PROVER || 'private-prover';
    const child = execFile(binary, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Error('Local private prover failed: ' + stderr));
      else resolve(stdout.trim());
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(witness === undefined ? undefined : JSON.stringify(witness));
  });
}

test('one aggregate receipt admits two distinct encrypted ballots on the private track', {
  skip: process.env.TOPIC_PROVER_MODE === 'execute' && 'recursive assumptions require actual succinct receipts',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-private-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const images = await Promise.all(['admission', 'tally', 'batch'].map(program => prove([program, 'image-id'])));
  const [admissionImageId, tallyImageId, batchImageId] = images as Hex[];
  const encryptionKey = await prove(['keygen', join(dir, 'election.key')]) as Hex;
  const { client, deploy, mined, mineTo } = await startProofChain(t);
  const [coordinator, alice, bob, sponsor] = await client.getAddresses();
  assert.ok(process.env.TOPIC_VERIFIER_ARTIFACT, 'Set TOPIC_VERIFIER_ARTIFACT to the built verifier');
  const verifierArtifact = verifierDeployment(await readFile(process.env.TOPIC_VERIFIER_ARTIFACT, 'utf8'));
  const verifier = (await mined(client.deployContract({ account: coordinator, ...verifierArtifact }))).contractAddress;
  assert.ok(verifier);

  const source = await deploy('NativeETHWeight'), graph = await deploy('Delegation');
  const factory = getContract({
    client, address: await deploy('BatchPrivateProposalFactory',
      [source, true, verifier, admissionImageId, tallyImageId, coordinator, batchImageId]),
    abi: parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
      'event InstanceCreated(address instance)'])
  });
  const start = await client.getBlockNumber() + 3n;
  const creation = await mined(factory.write.createProposal([source, graph, zeroHash, 2n, start, 10n, 2], { account: coordinator }));
  const [{ args: { instance } }] = parseEventLogs({ abi: factory.abi, logs: creation.logs, eventName: 'InstanceCreated' });
  const track = getContract({ client, address: instance, abi: parseAbi([
    'function setEncryptionKey(bytes32)', 'function configDigest() view returns(bytes32)',
    'function submitEncryptedBatch(bytes[],bytes)', 'function inboxCount() view returns(uint256)',
    'event EncryptedBallot(uint256 indexed index,address indexed caller,bytes32 indexed envelopeHash,bytes envelope)'
  ]) });
  await mined(track.write.setEncryptionKey([encryptionKey], { account: coordinator }));
  await mineTo(start);
  const chainId = await client.getChainId(), config = await track.read.configDigest();
  const scope = { chainId, track: instance, action: zeroHash, encryptionKey, admissionImageId, tallyImageId, batchImageId };
  const entries: { envelope: Hex; receiptFile: string }[] = [];
  for (const [i, account] of [alice, bob].entries()) {
    const salt = toHex(randomBytes(32)), choice = i === 0 ? 1 : 2;
    const signature = await client.signTypedData({ account, ...privateCommand(chainId, instance, config, choice, salt) });
    const receiptFile = i + '.r0', path = join(dir, receiptFile);
    const timestamp = performance.now();
    const publicFile = JSON.parse(await prove(['admission', 'compose', path], { ...scope, kind: 0, account, choice, salt, signature }));
    const seconds = ((performance.now() - timestamp) / 1000).toFixed(1);
    const publicReceipt = await readFile(path);
    for (const secret of [salt, signature]) {
      assert.ok(!publicReceipt.includes(Buffer.from(secret.slice(2), 'hex')));
      assert.ok(!publicReceipt.includes(Buffer.from(secret, 'utf8')));
    }
    t.diagnostic('Composable admission ' + i + ': ' + seconds + 's, ' + publicReceipt.length + ' receipt bytes');
    assert.equal(publicFile.seal, null);
    assert.equal(publicFile.envelope.length, 334);
    entries.push({ envelope: publicFile.envelope, receiptFile });
  }

  const manifest = join(dir, 'batch.json'), output = join(dir, 'receipt.json');
  await writeFile(manifest, JSON.stringify({ ...scope, entries: [{ ...entries[0], receiptFile: entries[1].receiptFile }] }));
  await assert.rejects(prove(['batch', 'execute', manifest, output]), /admission does not match/);
  await writeFile(manifest, JSON.stringify({ ...scope, entries }));
  const timestamp = performance.now();
  await prove(['batch', 'prove', manifest, output]);
  const seconds = ((performance.now() - timestamp) / 1000).toFixed(1);
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(result.envelopes, entries.map(e => e.envelope));
  assert.equal(result.seal.length, 522);
  await assert.rejects(track.simulate.submitEncryptedBatch([[...result.envelopes].reverse(), result.seal], { account: sponsor }));
  const receipt = await mined(track.write.submitEncryptedBatch([result.envelopes, result.seal], { account: sponsor }));
  assert.equal(await track.read.inboxCount(), 2n);
  const events = parseEventLogs({ abi: track.abi, logs: receipt.logs, eventName: 'EncryptedBallot' });
  assert.deepEqual(events.map(e => e.args.envelopeHash), entries.map(e => sha256(e.envelope)));
  t.diagnostic('Proved two admissions in ' + seconds + 's and published the aggregate with ' + receipt.gasUsed + ' gas');
});
