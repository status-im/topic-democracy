import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { expect, type Page } from '@playwright/test';
import { encodeFunctionData, getAddress, parseAbi, parseEther } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { leafFor, makeFile, readBallotFile, type SignedBallot } from '../../app/actions-ui/ballotFiles.ts';
import { packedAbi } from '../../app/actions-ui/packedInbox.ts';
import { governance } from '../../app/actions-ui/contracts.ts';
import { relayConfig } from '../../relayer/config.ts';
import { createPublisher } from '../../relayer/publisher.ts';
import { relayServer } from '../../relayer/server.ts';
import { RelayStore } from '../../relayer/store.ts';
import { ballot } from '../../utils/signedVote.ts';
import { dashboardFixture } from './fixture.ts';

test('a voter signs without paying gas and a collector with no wallet submits a batch and verifies its on-chain receipt', { timeout: 120_000 }, async t => {
  const { browser, url, rpcUrl, client, installWallet, deployment } = await dashboardFixture(t);
  const { addresses, chainId } = deployment;
  const [voter, collector] = await client.getAddresses();
  const wait = { timeout: 18_000 };
  const wallet = await browser.newContext();
  await installWallet(wallet);
  let page = await wallet.newPage();
  page.setDefaultTimeout(wait.timeout);
  const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
  const status = (page: Page, match: RegExp) => expect(page.getByRole('status').filter({ hasText: match })).toBeVisible(wait);
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Sponsored voters');
  await page.getByLabel('Ballot processing').selectOption(addresses.EnrolledProposalFactory);
  await page.getByLabel('Start delay (blocks)').fill('0');
  await press(page, 'Review sub-democracy');
  await press(page, 'Create sub-democracy');
  await page.getByRole('link', { name: 'Open sub-democracy' }).click();
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  await page.getByLabel('Proposal name').fill('Authorize an allowance');
  await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(addresses.MiniMeToken);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({
    abi: parseAbi(['function approve(address,uint256) returns (bool)']), functionName: 'approve', args: [collector, 1n] }));
  await press(page, 'Review proposal');
  await press(page, 'Submit proposal');
  const link = page.getByRole('link', { name: 'Open proposal' });
  const trackUrl = new URL((await link.getAttribute('href'))!, url).href;
  const proposal = getAddress(trackUrl.split('/').at(-1)!);
  const [creation] = await client.getContractEvents({ abi: governance, eventName: 'ProposalCreated', args: { approval: proposal },
    fromBlock: BigInt(deployment.deploymentBlock), strict: true });
  const veto = creation.args.veto;
  const start = await client.readContract({ address: proposal, abi: packedAbi, functionName: 'blockStart' });
  const height = await client.getBlockNumber();
  if (height < start) await client.mine({ blocks: Number(start - height) });

  const config = relayConfig({ RELAYER_TRACKS: [proposal, veto].join(','), RELAYER_ORIGINS: url, RELAYER_PRIVATE_KEY: generatePrivateKey(), RELAYER_RPC_URL: rpcUrl });
  const store = new RelayStore(':memory:');
  t.after(() => store.close());
  const publisher = await createPublisher(config, store);
  await client.setBalance({ address: publisher.address, value: parseEther('1') });
  const server = relayServer(config, store, publisher);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const relayerUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/ballots/';
  async function openTrack(page: Page) {
    page.setDefaultTimeout(wait.timeout);
    await page.route('**/31337.json', route => route.fulfill({ json: { ...deployment, relayerUrl } }));
    await page.goto(trackUrl);
    await page.getByText('Portable signed ballots', { exact: true }).click();
  }
  page = await wallet.newPage();
  await openTrack(page);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  for (const [name, address] of [['Approval', proposal], ['Veto', veto]]) {
    const panel = page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await expect(panel.getByText(address, { exact: true })).toBeVisible(wait);
  }
  const nonce = await client.getTransactionCount({ address: voter });
  await page.getByLabel('Ballot choice').selectOption({ label: 'Blank' });
  const download = page.waitForEvent('download');
  await press(page, 'Sign and send to relayer');
  await status(page, /Relayer accepted 1 signed ballot/);
  assert.equal(await client.getTransactionCount({ address: voter }), nonce);
  const path = await (await download).path();
  const { votes: [signed] } = await readBallotFile(await readFile(path!, 'utf8'), chainId, proposal);
  assert.equal(signed.voter, getAddress(voter));
  assert.equal(signed.choice, 4);
  const id = leafFor(chainId, proposal, signed);
  assert.equal(store.status(id)?.state, 'queued');
  await press(page, 'Refresh relay status');
  await status(page, /Queued at relayer/);
  await press(page, 'Check ballot inclusion');
  await status(page, /Ballot absent from the published inbox/);

  const guest = await browser.newPage();
  await openTrack(guest);
  const second: SignedBallot = { voter: collector, choice: 1, signature: await client.signTypedData({ account: collector, ...ballot(chainId, proposal, 1) }) };
  const batch = makeFile(chainId, proposal, [signed, second]);
  await guest.getByLabel('Import ballot files').setInputFiles({ name: 'batch.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(batch)) });
  await status(guest, /2 verified ballots/);
  await expect(guest.getByRole('option', { name: /· Blank$/ })).toHaveCount(1);
  await expect(guest.getByRole('button', { name: 'Publish ballots to inbox' })).toBeDisabled(wait);
  await press(guest, 'Send ballots to relayer');
  await status(guest, /Relayer accepted 2 signed ballots/);
  assert.equal(store.next(chainId, proposal, 10).length, 2);
  await press(guest, 'Refresh relay status');
  await status(guest, /Queued at relayer/);
  await publisher.tick();
  await press(guest, 'Refresh relay status');
  await status(guest, /Relayer signed the publication transaction/);
  const hash = store.status(id)!.transactionHash!;
  assert.equal(getAddress((await client.waitForTransactionReceipt({ hash })).from), publisher.address);
  await publisher.tick();
  await press(guest, 'Refresh relay status');
  await status(guest, /Relayer reports confirmation in batch 0, record 0/);
  await press(guest, 'Check ballot inclusion');
  await status(guest, /Ballot confirmed in batch 0, record 0/);

  // This veto can only be included in one block. Send the ballot while that block is still pending.
  const vetoQuery = { address: veto, abi: packedAbi };
  const end = await client.readContract({ ...vetoQuery, functionName: 'voteBlockEnd' });
  assert.equal(await client.readContract({ ...vetoQuery, functionName: 'blockStart' }), end);
  await page.getByLabel('Ballot track').selectOption('veto');
  await page.getByText('Portable signed ballots', { exact: true }).click();
  await expect(page.getByLabel('Ballot choice')).toHaveValue('2');
  const signVeto = page.getByRole('button', { name: 'Sign and send to relayer', exact: true });
  const sendVeto = page.getByRole('button', { name: 'Send ballots to relayer', exact: true });
  await expect(signVeto).toBeDisabled(wait);
  await client.mine({ blocks: Number(end - 2n - await client.getBlockNumber()) });
  const beforeVeto = await client.snapshot();
  await client.mine({ blocks: 1 });
  await expect(signVeto).toBeEnabled(wait);
  const vetoPanel = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Veto', exact: true }) });
  await expect(vetoPanel.getByText('Scheduled · Submit now for the opening block', { exact: true })).toBeVisible(wait);
  await signVeto.click();
  await status(page, /Relayer accepted 1 signed ballot/);
  await expect(sendVeto).toBeEnabled(wait);
  await publisher.tick();
  const vetoTx = store.pending(chainId);
  assert.ok(vetoTx);
  assert.equal(vetoTx.track, veto);
  const vetoReceipt = await client.waitForTransactionReceipt({ hash: vetoTx.hash });
  assert.equal(vetoReceipt.status, 'success');
  assert.equal(vetoReceipt.blockNumber, end);
  await expect(vetoPanel.getByText('Voting · Voting submissions closed', { exact: true })).toBeVisible(wait);
  await expect(signVeto).toBeDisabled(wait);
  await expect(sendVeto).toBeDisabled(wait);
  await press(page, 'Check ballot inclusion');
  await status(page, /Ballot confirmed in batch 0, record 0/);

  // Start two blocks before the veto. Give the app less than the two-second block
  // interval to detect the next head, without depending on CI wall-clock speed.
  await client.revert({ id: beforeVeto });
  const direct = await browser.newContext();
  await installWallet(direct);
  page = await direct.newPage();
  await page.clock.install();
  await openTrack(page);
  // Let startup finish, then advance past the four-second directory scan.
  // The next scan must fall outside the 3.5 seconds of veto checks below.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 5_000);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByLabel('Ballot track').selectOption('veto');
  await expect(page.getByText(veto, { exact: true }).first()).toBeVisible(wait);
  const rejectVeto = page.getByRole('button', { name: 'Vote reject', exact: true });
  await expect(rejectVeto).toBeDisabled(wait);
  await client.mine({ blocks: 1 });
  await page.clock.fastForward(1_500);
  await expect(rejectVeto).toBeEnabled(wait);
  // A short reorg can reopen the exact same window on the already open page.
  const beforeClose = await client.snapshot();
  await client.mine({ blocks: 1 });
  await page.clock.fastForward(1_000);
  await expect(rejectVeto).toBeDisabled(wait);
  await client.revert({ id: beforeClose });
  await page.clock.fastForward(1_000);
  await expect(rejectVeto).toBeEnabled(wait);
  await page.clock.resume();
  const lastChance = await client.snapshot();
  await press(page, 'Vote reject');
  await status(page, /Rejection vote recorded/);
  assert.equal(await client.getBlockNumber(), end);
  assert.equal(await client.readContract({ address: veto, abi: parseAbi(['function voteMap(address) view returns (uint8)']),
    functionName: 'voteMap', args: [voter] }), 1);
  await expect(page.getByRole('button', { name: 'Vote reject', exact: true })).toBeDisabled(wait);
  const enrolled = () => client.readContract({ ...vetoQuery, functionName: 'enrolled', args: [voter] });
  assert.equal(await enrolled(), false); // A delegate can still vote without enrolling.
  await client.revert({ id: lastChance });
  await press(page, 'Enroll and vote blank');
  await status(page, /Wallet enrolled and blank vote recorded/);
  assert.equal(await client.getBlockNumber(), end);
  assert.equal(await enrolled(), true);
  assert.equal(await client.readContract({ address: veto, abi: parseAbi(['function voteMap(address) view returns (uint8)']),
    functionName: 'voteMap', args: [voter] }), 4);
});
