import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { getAddress, parseAbi, zeroHash, type Address } from 'viem';
import { dashboardFixture } from './fixture.ts';

async function openLaunch(t: TestContext, useEnrolledDefault = false) {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t);
  const { addresses } = deployment;
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const wait = { timeout: 15_000 };
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  if (useEnrolledDefault) await page.route('**/31337.json', route => route.fulfill({
    json: { ...deployment, addresses: { ...addresses, ProposalFactory: addresses.EnrolledProposalFactory } }
  }));
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Factory review');
  await page.getByRole('combobox', { name: /^Voting asset/ }).selectOption('native');
  return { client, addresses, page, wait, press };
}

test('the root topic uses the reviewed deployment default even when the on-chain default differs', async t => {
  const { client, addresses, page, wait, press } = await openLaunch(t, true);
  await page.getByLabel('Tabulation period (blocks)').fill('1');
  await press('Review sub-democracy');
  await expect(page.locator('.review')).toContainText('Enrolled holders', wait);
  await press('Create sub-democracy');
  const link = page.getByRole('link', { name: 'Open sub-democracy' });
  await expect(link).toBeVisible(wait);
  const child = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  const abi = parseAbi(['function topicInfo(bytes32) view returns ((bytes32 parent,address approval,address veto,address proposalFactory,uint256 stake,uint8 quorum,uint256 delay,uint256 voting,uint256 tabulation))']);
  const topic = await client.readContract({ address: child, abi, functionName: 'topicInfo', args: [zeroHash] });
  assert.equal(topic.proposalFactory, getAddress(addresses.EnrolledProposalFactory));
});

test('launch review rejects a changed implementation, electorate or controller before signing', { timeout: 90_000 }, async t => {
  const { client, addresses, page, wait, press } = await openLaunch(t);
  const [account, next] = await client.getAddresses();
  const abi = parseAbi(['function setImplementation(address)', 'function changeController(address)', 'function base() view returns (address)']);
  async function rotate(address: Address, functionName: 'setImplementation' | 'changeController', value: Address) {
    const hash = await client.writeContract({ address, abi, functionName, account, args: [value] });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  async function review() {
    await press('Review sub-democracy');
    await expect(page.getByRole('heading', { name: 'Launch review' })).toBeVisible(wait);
  }
  async function expectBlocked(message: RegExp) {
    const nonce = await client.getTransactionCount({ address: account });
    await press('Create sub-democracy');
    const opened = page.getByRole('link', { name: 'Open sub-democracy' });
    await expect(page.getByRole('alert').or(opened)).toBeVisible(wait);
    assert.equal(await client.getTransactionCount({ address: account }), nonce);
    await expect(page.getByRole('alert')).toContainText(message);
    await expect(opened).toHaveCount(0);
  }

  const processing = page.getByLabel('Ballot processing');
  const enrolled = addresses.EnrolledProposalFactory;
  const model = await client.readContract({ address: enrolled, abi, functionName: 'base' });
  await processing.selectOption(enrolled);
  await page.getByLabel('Tabulation period (blocks)').fill('1');
  await review();
  await expect(page.locator('.review')).toContainText('Enrolled holders');
  await expect(page.locator('.review')).toContainText(model);
  await rotate(enrolled, 'setImplementation', addresses.Proposal);
  await expectBlocked(/implementation changed/i);

  // A longer claims window must not silently turn the named enrollment option into a claims election.
  await page.getByLabel('Tabulation period (blocks)').fill('4');
  await press('Review sub-democracy');
  await expect(page.getByRole('alert')).toContainText(/selected electorate/i, wait);
  await expect(page.getByRole('button', { name: 'Create sub-democracy' })).toHaveCount(0);

  await processing.selectOption('custom');
  await page.getByLabel('Proposal factory address').fill(enrolled);
  await review();
  await expect(page.locator('.review')).toContainText('Individual claims');
  await rotate(enrolled, 'setImplementation', model);
  await expectBlocked(/implementation changed/i);

  await rotate(addresses.PackedProposalFactory, 'setImplementation', model);
  await processing.selectOption(addresses.PackedProposalFactory);
  await press('Review sub-democracy');
  await expect(page.getByRole('alert')).toContainText(/selected electorate/i, wait);
  await expect(page.getByRole('button', { name: 'Create sub-democracy' })).toHaveCount(0);

  await processing.selectOption('');
  await review();
  await rotate(addresses.ProposalFactory, 'changeController', next);
  await expectBlocked(/factory control changed/i);
});
