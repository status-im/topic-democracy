import { generateKeyPairSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { expect } from '@playwright/test';
import { concatHex, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, parseAbiParameters,
  recoverTypedDataAddress, sha256, toHex, zeroAddress, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { governance } from '../../app/actions-ui/contracts.ts';
import { privateAbi, privateCommand } from '../../app/actions-ui/privateInbox.ts';
import { startPrivateWalletProver } from '../../scripts/private-wallet-prover.ts';
import { verifierDeployment } from '../../utils/riscZeroVerifier.ts';
import { privateRelayId } from '../../utils/privateEnvelope.ts';
import { dashboardFixture } from './fixture.ts';

const abi = parseAbi(['function blockStart() view returns(uint256)', 'function voteBlockEnd() view returns(uint256)',
  'function token() view returns(address)', 'function delegation() view returns(address)', 'function quorum() view returns(uint8)',
  'function inboxDigest() view returns(bytes32)', 'function tabulationBlockEnd() view returns(uint256)',
  'function approve(address,uint256) returns(bool)', 'function result() view returns(uint8)']);

const realAdmission = process.env.TOPIC_BROWSER_PROVER === '1';

test('a private track uses the local voter prover, publishes ciphertext, verifies inclusion and accepts a private tally', { timeout: realAdmission ? 125 * 60_000 : 120_000 }, async t => {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t);
  const [wallet, recipient] = await client.getAddresses();
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const artifact = JSON.parse(await readFile('out/PrivateBatch.t.sol/PrivateGroth16ShapeFixture.json', 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  const real = realAdmission ? verifierDeployment(await readFile(process.env.TOPIC_VERIFIER_ARTIFACT!, 'utf8')) : undefined;
  const tx = real ? await client.deployContract({ account: wallet, ...real }) :
    await client.deployContract({ account: wallet, abi: artifact.abi, bytecode: artifact.bytecode.object });
  const verifier = (await client.waitForTransactionReceipt({ hash: tx })).contractAddress!;
  async function imageId(guest: string): Promise<Hex> {
    if (!realAdmission) return keccak256(toHex('private-' + guest));
    const { stdout } = await promisify(execFile)(process.env.TOPIC_PRIVATE_PROVER || 'private-prover', [guest, 'image-id']);
    return stdout.trim() as Hex;
  }
  const [admission, image] = await Promise.all([imageId('admission'), imageId('tally')]);
  const batchImage = keccak256(toHex('private-batch'));
  const sponsor = url + '/v1/private-ballots';
  const privateDeployment = { ...deployment, privateRelayerUrl: sponsor,
    privateAdmissionImageId: admission, privateTallyImageId: image, ...(!realAdmission && { privateBatchImageId: batchImage }), addresses: { ...deployment.addresses, TallyVerifier: verifier } };
  await page.route('**/31337.json', route => route.fulfill({ json: privateDeployment }));
  const wait = { timeout: 20_000 };
  page.setDefaultTimeout(wait.timeout);
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  async function mine(height: bigint) { const head = await client.getBlockNumber(); if (height > head) await client.mine({ blocks: Number(height - head) }); }
  await page.goto(url + '/#/democracy/' + deployment.addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Private delegation vote');
  await page.getByLabel('Stake in base units').fill('0');
  await page.getByLabel('Start delay (blocks)').fill('5');
  await page.getByLabel('Voting period (blocks)').fill('20');
  await page.getByLabel('Tabulation period (blocks)').fill('5');
  await page.getByLabel('Ballot processing').selectOption('private');
  await page.getByLabel('Key coordinator wallet').fill(recipient);
  if (!realAdmission) {
    await page.getByLabel('Private electorate').selectOption('whole');
    await expect(page.getByRole('checkbox', { name: /sum of all holder balances/ })).toBeVisible(wait);
    await page.getByLabel('Private electorate').selectOption('enrolled');
  }
  await press('Deploy private factory');
  await expect(page.locator('input[name=receiptFactory]')).toHaveValue(/^0x[0-9a-f]{40}$/i, wait);
  const privateFactory = getAddress(await page.locator('input[name=receiptFactory]').inputValue());
  const reviewedBase = await client.readContract({ address: privateFactory, abi: parseAbi(['function base() view returns(address)']), functionName: 'base' });
  await press('Review sub-democracy');
  await expect(page.locator('.review').getByText('Encrypted commands')).toBeVisible();
  await press('Create sub-democracy');
  const openChild = page.getByRole('link', { name: 'Open sub-democracy' });
  await expect(openChild).toBeVisible(wait);
  const childPath = await openChild.getAttribute('href');
  assert.ok(childPath);
  await openChild.click();
  await page.locator('a[href="' + childPath + '/topic/' + zeroHash + '/new"]').click();
  await page.getByLabel('Proposal name').fill('Private allowance');
  await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(deployment.addresses.MiniMeToken);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi, functionName: 'approve', args: [recipient, 1n] }));
  await press('Review proposal');
  await expect(page.getByRole('button', { name: 'Submit proposal' })).toHaveCount(0);
  const download = page.waitForEvent('download'); await press('Export public key request');
  const publicRequest = await readFile((await (await download).path())!);
  const coordinatorContext = await browser.newContext(); await installWallet(coordinatorContext, 1);
  const coordinatorPage = await coordinatorContext.newPage();
  await coordinatorPage.route('**/31337.json', route => route.fulfill({ json: privateDeployment }));
  await coordinatorPage.goto(page.url());
  await coordinatorPage.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await coordinatorPage.getByText('Provision keys for another proposer').click();
  const request = JSON.parse(publicRequest.toString());
  await coordinatorPage.getByLabel('Import public key request').setInputFiles({ name: 'changed.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...request, calldata: '0x1234' })) });
  await expect(coordinatorPage.getByText(/do not match the current proposal/)).toBeVisible(wait);
  await expect(coordinatorPage.getByRole('button', { name: 'Reserve track keys' })).toHaveCount(0);
  await coordinatorPage.getByLabel('Import public key request').setInputFiles({ name: 'request.json', mimeType: 'application/json', buffer: publicRequest });
  const publicKey = () => toHex(Buffer.from(generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x!, 'base64url'));
  const key = publicKey(), vetoKey = publicKey();
  await coordinatorPage.getByRole('button', { name: 'Mudar para português' }).click();
  await coordinatorPage.getByLabel('Chave pública X25519 de aprovação').fill('0x01');
  await coordinatorPage.getByRole('button', { name: 'Reservar chaves das votações' }).click();
  await expect(coordinatorPage.getByText('Informe a chave pública de aprovação com o prefixo 0x seguido de 64 dígitos hexadecimais.')).toBeVisible(wait);
  await coordinatorPage.getByRole('button', { name: 'Switch to English' }).click();
  await coordinatorPage.getByLabel('Approval X25519 public key').fill(key);
  await coordinatorPage.getByLabel('Veto X25519 public key').fill(key);
  await coordinatorPage.getByRole('button', { name: 'Reserve track keys' }).click();
  await expect(coordinatorPage.getByText('Use two different, nonzero public keys.')).toBeVisible(wait);
  await coordinatorPage.getByLabel('Veto X25519 public key').fill(vetoKey);
  await coordinatorPage.getByRole('button', { name: 'Reserve track keys' }).click();
  await expect(coordinatorPage.getByText('Both public keys reserved for this proposal.')).toBeVisible(wait);
  await coordinatorContext.close();
  await press('Submit proposal');
  const open = page.getByRole('link', { name: 'Open proposal' });
  await expect(open).toBeVisible(wait);
  const track = getAddress((await open.getAttribute('href'))!.split('/').at(-1)!);
  await open.click();
  await expect(page.getByRole('heading', { name: 'Encrypted ballots' })).toBeVisible(wait);
  // A disconnected account must not leave its private selection or prover pairing behind.
  const privateChoice = page.getByLabel('Private choice');
  const pairing = page.getByLabel('One-use local prover connection');
  await privateChoice.selectOption('1');
  await pairing.fill('local-test-pairing');
  await page.locator('.top-controls .connected').click();
  await page.getByRole('button', { name: 'Disconnect wallet' }).click();
  await expect(pairing).toHaveValue('');
  await expect(privateChoice).toHaveValue('2');
  await privateChoice.selectOption('1');
  await pairing.fill('reader-pairing');
  const imported = { version: 1, chainId: 31337, proposal: track, envelope: toHex(7, { size: 166 }), seal: toHex(3, { size: 260 }) };
  await page.getByLabel('Import encrypted ballot or inclusion receipt').setInputFiles({
    name: 'reader.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)),
  });
  await expect(page.getByText('Encrypted ballot loaded.')).toBeVisible(wait);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await expect(page.locator('.top-controls .connected')).toBeVisible(wait);
  await expect(privateChoice).toHaveValue('1');
  await expect(pairing).toHaveValue('reader-pairing');
  await expect(page.getByLabel('Ciphertext hash', { exact: true })).toHaveValue(sha256(imported.envelope));
  // A change of owner, unlike the first connection, must clear all three inputs.
  async function selectAccount(index: number, expected: Address) {
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('fixture:select-account', { detail })), index);
    await expect(page.locator('.top-controls .connected')).toHaveAttribute('title', getAddress(expected), wait);
  }
  await selectAccount(1, recipient);
  await expect(pairing).toHaveValue('');
  await expect(privateChoice).toHaveValue('2');
  await expect(page.getByLabel('Ciphertext hash', { exact: true })).toHaveValue('');
  await selectAccount(0, wallet);
  // Discarding an unfinished proof must release the track controls for the next wallet.
  let proving = false, finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  await page.route(url + '/admission', async route => {
    proving = true;
    await gate;
    await route.fulfill({ status: 503, body: '' });
  }, { times: 1 });
  await pairing.fill(url + '/admission#' + '0'.repeat(64));
  await page.getByRole('combobox', { name: /^Authorization/ }).selectOption('1');
  await press('Generate encrypted ballot locally');
  try {
    await expect.poll(() => proving, wait).toBe(true);
    await expect(page.getByLabel('Ballot track')).toBeDisabled();
    await selectAccount(1, recipient);
    await expect(page.getByLabel('Ballot track')).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Select Veto' })).toBeEnabled();
  } finally { finish(); }
  await selectAccount(0, wallet);
  assert.equal(await page.getByRole('button', { name: 'Vote approve' }).count(), 0);
  assert.equal(await page.getByText('Portable signed ballots', { exact: true }).count(), 0);
  const read = { address: track, abi: privateAbi };
  if (!realAdmission) assert.equal(await client.readContract({ address: track, abi: parseAbi(['function batchImageId() view returns(bytes32)']), functionName: 'batchImageId' }), batchImage);
  const [born] = await client.getContractEvents({ address: getAddress(request.democracy), abi: governance,
    eventName: 'ProposalCreated', fromBlock: 0n, args: { approval: track }, strict: true });
  const creation = decodeFunctionData({ abi: governance, data: (await client.getTransaction({ hash: born.transactionHash })).input });
  assert.equal(creation.functionName, 'newPrivateProposalWithBond');
  const pairDigest = keccak256(encodeAbiParameters(parseAbiParameters('bytes32,bytes32,bytes32'), [request.scope, key, vetoKey]));
  assert.equal(creation.args?.at(-1), keccak256(encodeAbiParameters(parseAbiParameters('address,address,bytes32'), [privateFactory, reviewedBase, pairDigest])));
  assert.equal(await client.readContract({ ...read, functionName: 'encryptionKey', blockNumber: born.blockNumber }), key);
  assert.equal(await client.readContract({ ...read, address: born.args.veto, functionName: 'encryptionKey', blockNumber: born.blockNumber }), vetoKey);
  assert.equal(await page.getByRole('button', { name: 'Pin track encryption key' }).count(), 0);
  const config = await client.readContract({ ...read, functionName: 'configDigest' });
  const start = await client.readContract({ address: track, abi, functionName: 'blockStart' });
  await mine(start);
  await press('Enroll holder');
  await expect.poll(() => client.readContract({ ...read, functionName: 'enrolledCount' }), wait).toBe(1n);
  const seal = (image: Hex, digest: Hex) => concatHex([image, digest, toHex(0, { size: 196 })]);
  async function localCommand(kind: 0 | 1) {
    const envelope = toHex(kind + 1, { size: 166 });
    const caller: Address = kind ? getAddress(wallet) : zeroAddress;
    const proof = seal(admission, sha256(encodeAbiParameters(parseAbiParameters('bytes32,bytes32,uint256,address,bytes32'),
      [config, key, BigInt(kind), caller, sha256(envelope)])));
    // Exercise the actual one-use server and browser request. The native receipt is tested separately.
    const local = await startPrivateWalletProver(url, realAdmission ? undefined : async witness => {
      const w = JSON.parse(witness);
      assert.equal(w.choice, 1); assert.equal(w.kind, kind); assert.equal(getAddress(w.account), getAddress(wallet));
      assert.equal(w.encryptionKey, key); assert.equal(w.admissionImageId, admission); assert.equal(w.tallyImageId, image);
      if (!kind) assert.equal(await recoverTypedDataAddress({ ...privateCommand(31337, track, config, 1, w.salt), signature: w.signature }), getAddress(wallet));
      else assert.equal(w.signature, '0x');
      return { version: 1, chainId: 31337, track, kind, caller, envelope, seal: proof };
    });
    t.after(() => local.server.close());
    await page.getByLabel('Private choice').selectOption('1');
    await page.getByRole('combobox', { name: /^Authorization/ }).selectOption(String(kind));
    await page.getByLabel('One-use local prover connection').fill(local.pairing);
    if (realAdmission) {
      const metrics = await context.newCDPSession(page);
      await metrics.send('Performance.enable');
      let peak = 0, samples = 0;
      async function sample() {
        const { metrics: values } = await metrics.send('Performance.getMetrics');
        peak = Math.max(peak, values.find(v => v.name === 'JSHeapUsedSize')!.value);
        samples++;
      }
      await sample();
      const timer = setInterval(() => { void sample().catch(() => {}); }, 500);
      const start = performance.now();
      try {
        await press('Generate encrypted ballot locally');
        await page.waitForFunction(() => document.querySelector('[aria-label="Private voting"] [role="alert"]') ||
          Array.from(document.querySelectorAll('label')).find(l => l.textContent?.trim() === 'Ciphertext hash')?.querySelector('input')?.value,
          undefined, { timeout: 120 * 60_000 });
        await expect(page.getByLabel('Ciphertext hash', { exact: true })).toHaveValue(/^0x[0-9a-f]{64}$/, wait);
        await sample();
        t.diagnostic('Browser to local admission: ' + ((performance.now() - start) / 1000).toFixed(1) + ' s, peak renderer JS heap ' +
          (peak / (1024 * 1024)).toFixed(1) + ' MiB (' + samples + ' samples).');
      } finally { clearInterval(timer); await metrics.detach(); }
      const downloaded = page.waitForEvent('download'); await press('Export encrypted ballot');
      const result = JSON.parse(await readFile((await (await downloaded).path())!, 'utf8'));
      return { envelope: result.envelope as Hex, seal: result.seal as Hex };
    }
    await press('Generate encrypted ballot locally');
    await expect(page.getByLabel('Ciphertext hash', { exact: true })).toHaveValue(sha256(envelope), wait);
    return { envelope, seal: proof };
  }
  const signed = await localCommand(0);
  const exported = page.waitForEvent('download');
  await press('Export encrypted ballot');
  const portable = JSON.parse(await readFile((await (await exported).path())!, 'utf8'));
  assert.deepEqual(Object.keys(portable).sort(), ['caller', 'chainId', 'envelope', 'kind', 'seal', 'track', 'version']);
  // A newly selected choice or authorization must not publish the old command.
  const publishSigned = page.getByRole('button', { name: 'Publish encrypted ballot', exact: true });
  const sendSigned = page.getByRole('button', { name: 'Send ciphertext to relayer' });
  await privateChoice.selectOption('2');
  await expect(publishSigned).toBeDisabled();
  await expect(sendSigned).toBeDisabled();
  await privateChoice.selectOption('1');
  await expect(publishSigned).toBeEnabled();
  const auth = page.getByRole('combobox', { name: /^Authorization/ });
  await auth.selectOption('1');
  await expect(publishSigned).toBeDisabled();
  await auth.selectOption('0');
  await expect(sendSigned).toBeEnabled();
  let sponsorship = false;
  await page.route(sponsor, route => {
    const payload = route.request().postDataJSON();
    assert.deepEqual(payload, { version: 1, chainId: 31337, proposal: track, ...signed });
    sponsorship = true;
    return route.fulfill({ status: 202, json: { ids: [privateRelayId(31337, track, signed.envelope)] } });
  });
  await press('Send ciphertext to relayer');
  await expect.poll(() => sponsorship, wait).toBe(true);
  await press('Publish encrypted ballot');
  await expect.poll(() => client.readContract({ ...read, functionName: 'inboxCount' }), wait).toBe(1n);
  const relayId = privateRelayId(31337, track, signed.envelope);
  await page.route(sponsor + '/' + relayId, route => route.fulfill({ json: { id: relayId, track, state: 'confirmed', index: '0' } }));
  await press('Refresh private relay status');
  await expect(page.getByText(/Relayer reports confirmation at position 0/)).toBeVisible(wait);
  await press('PT — Mudar para português');
  await press('Atualizar estado do envio patrocinado');
  await expect(page.getByText(/O serviço de patrocínio informa a confirmação na posição 0/)).toBeVisible(wait);
  await press('EN — Switch to English');
  await press('Check ciphertext inclusion');
  await expect(page.getByText(/Ciphertext confirmed at position 0/)).toBeVisible(wait);
  const position = page.getByLabel('Inbox position (optional)');
  await position.fill('1');
  await expect(page.getByText(/Ciphertext confirmed at position 0/)).toHaveCount(0);
  await position.fill('0');
  const downloaded = page.waitForEvent('download'); await press('Save inclusion receipt');
  const receipt = JSON.parse(await readFile((await (await downloaded).path())!, 'utf8'));
  assert.deepEqual(receipt, { format: 'private-inclusion', version: 1, chainId: 31337, track, envelopeHash: sha256(signed.envelope), index: '0' });
  if (realAdmission) {
    assert.equal(await client.readContract({ ...read, functionName: 'envelopeHashAt', args: [0n] }), sha256(signed.envelope));
    const [event] = await client.getContractEvents({ ...read, eventName: 'EncryptedBallot', fromBlock: start, strict: true, args: { index: 0n } });
    const publication = await client.getTransactionReceipt({ hash: event.transactionHash });
    t.diagnostic('Verified and published a 166-byte ciphertext with its 260-byte admission seal using ' + publication.gasUsed + ' gas.');
    return;
  }
  await press('Publish encrypted ballot');
  await expect(page.getByText('Encrypted ballot already included at position 0.')).toBeVisible(wait);
  assert.equal(await client.readContract({ ...read, functionName: 'inboxCount' }), 1n);
  await page.getByLabel('Ciphertext hash', { exact: true }).fill(zeroHash);
  await expect(page.getByText('Encrypted ballot already included at position 0.')).toHaveCount(0);
  await press('Check ciphertext inclusion');
  await expect(page.getByText(/Inclusion could not be verified from this RPC/)).toBeVisible(wait);
  const direct = await localCommand(1);
  assert.equal(await page.getByRole('button', { name: 'Send ciphertext to relayer' }).count(), 0);
  await press('Publish direct encrypted override');
  await expect.poll(() => client.readContract({ ...read, functionName: 'envelopeHashAt', args: [1n] }), wait).toBe(sha256(direct.envelope));
  const close = await client.readContract({ address: track, abi, functionName: 'voteBlockEnd' });
  await mine(close + 1n); await press('Pin closing block');
  const hash = (await client.getBlock({ blockNumber: close })).hash;
  await expect.poll(() => client.readContract({ ...read, functionName: 'snapshotHash' }), wait).toBe(hash);
  const [action, weight, graph, digest, quorum] = await Promise.all([client.readContract({ ...read, functionName: 'dataHash' }),
    client.readContract({ address: track, abi, functionName: 'token' }), client.readContract({ address: track, abi, functionName: 'delegation' }),
    client.readContract({ address: track, abi, functionName: 'inboxDigest' }), client.readContract({ address: track, abi, functionName: 'quorum' })]);
  const totals = [0n, 0n, 0n, 0n, 0n] as const;
  const journal = encodeAbiParameters(parseAbiParameters('uint256,address,bytes32,address,address,uint256,bytes32,bytes32,uint256,uint256,bytes32,bytes32,uint256[5]'),
    [31337n, track, action, weight, graph, close, hash, digest, 2n, BigInt(quorum), config, key, totals]);
  const file = { imageId: image, journal, seal: seal(image, sha256(journal)), totals: totals.map(String) };
  await page.getByLabel('Submit private tally receipt').setInputFiles({ name: 'proof.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  await expect.poll(() => client.readContract({ ...read, functionName: 'tallyProven' }), wait).toBe(true);
  await mine(await client.readContract({ address: track, abi, functionName: 'tabulationBlockEnd' }) + 1n);
  await press('Finalize track');
  await expect.poll(() => client.readContract({ address: track, abi, functionName: 'result' }), wait).toBe(1);
});
