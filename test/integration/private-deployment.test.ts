import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getAddress, parseAbi, toHex, zeroAddress } from 'viem';
import { deployLocal } from '../../scripts/deploy-local.ts';
import { startProofChain } from './proofChain.ts';

test('a private-only verifier configuration deploys a usable public root and publishes all private image IDs', async (t) => {
  const { client, rpcUrl, deploy } = await startProofChain(t);
  const verifier = await deploy('PrivateGroth16ShapeFixture', [], 'PrivateBatch.t');
  const directory = await mkdtemp(join(tmpdir(), 'private-deployment-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, '31337.json');
  const settings: Record<string, string | undefined> = {
    TOPIC_TALLY_IMAGE_ID: undefined,
    TOPIC_TALLY_VERIFIER: verifier,
    TOPIC_PRIVATE_ADMISSION_IMAGE_ID: toHex(1, { size: 32 }),
    TOPIC_PRIVATE_TALLY_IMAGE_ID: toHex(2, { size: 32 }),
    TOPIC_PRIVATE_BATCH_IMAGE_ID: toHex(3, { size: 32 }),
    RELAYER_PRIVATE_PUBLIC_URL: 'http://127.0.0.1:8788/v1/private-ballots',
  };
  for (const [name, value] of Object.entries(settings)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const manifest = await deployLocal(rpcUrl, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), manifest);
  assert.equal(manifest.addresses.TallyVerifier, getAddress(verifier));
  assert.equal(manifest.privateTallyImageId, settings.TOPIC_PRIVATE_TALLY_IMAGE_ID);
  assert.equal(manifest.privateAdmissionImageId, settings.TOPIC_PRIVATE_ADMISSION_IMAGE_ID);
  assert.equal(manifest.privateBatchImageId, settings.TOPIC_PRIVATE_BATCH_IMAGE_ID);
  assert.equal(manifest.privateRelayerUrl, settings.RELAYER_PRIVATE_PUBLIC_URL);
  const base = await client.readContract({
    address: manifest.addresses.PackedProposalFactory,
    abi: parseAbi(['function base() view returns(address)']),
    functionName: 'base',
  });
  assert.equal(
    await client.readContract({
      address: base,
      abi: parseAbi(['function verifier() view returns(address)']),
      functionName: 'verifier',
    }),
    zeroAddress
  );
  process.env.TOPIC_PRIVATE_BATCH_IMAGE_ID = settings.TOPIC_PRIVATE_ADMISSION_IMAGE_ID!;
  await assert.rejects(deployLocal(rpcUrl, path), /distinct image ID/);
});
