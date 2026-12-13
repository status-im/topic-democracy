import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { getAddress, parseAbi, toFunctionSelector, toHex, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { dashboardFixture } from './fixture.ts';

async function openLaunch(t: TestContext, preset?: 'enrolled' | 'optimistic') {
  const { browser, url, rpcUrl, client, deployment, installWallet } = await dashboardFixture(t);
  const { addresses } = deployment;
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const wait = { timeout: 15_000 };
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  if (preset === 'enrolled') await page.route('**/31337.json', route => route.fulfill({
    json: { ...deployment, addresses: { ...addresses, ProposalFactory: addresses.EnrolledProposalFactory } }
  }));
  if (preset === 'optimistic') {
    const artifact = JSON.parse(await readFile('out/PackedProposal.t.sol/JournalFixture.json', 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const [account] = await client.getAddresses();
    const hash = await client.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, account });
    const verifier = getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress!);
    const tallyImageId = await client.readContract({ address: verifier, abi: parseAbi(['function IMAGE() view returns (bytes32)']), functionName: 'IMAGE' });
    await page.route('**/31337.json', route => route.fulfill({ json: { ...deployment, tallyImageId, addresses: { ...addresses, TallyVerifier: verifier } } }));
  }
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Factory review');
  await page.getByRole('combobox', { name: /^Voting asset/ }).selectOption('native');
  return { client, addresses, page, wait, press, rpcUrl };
}

test('the root topic uses the reviewed deployment default even when the on-chain default differs', async t => {
  const { client, addresses, page, wait, press } = await openLaunch(t, 'enrolled');
  await page.getByLabel('Tabulation period (blocks)').fill('1');
  await press('Review sub-democracy');
  await expect(page.locator('.review')).toContainText('Enrolled holders', wait);
  await expect(page.locator('.review')).not.toContainText('An incorrect tally can authorize execution');
  await press('Create sub-democracy');
  const link = page.getByRole('link', { name: 'Open sub-democracy' });
  await expect(link).toBeVisible(wait);
  const child = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  const abi = parseAbi(['function topicInfo(bytes32) view returns ((bytes32 parent,address approval,address veto,address proposalFactory,uint256 stake,uint8 quorum,uint256 delay,uint256 voting,uint256 tabulation))']);
  const topic = await client.readContract({ address: child, abi, functionName: 'topicInfo', args: [zeroHash] });
  assert.equal(topic.proposalFactory, getAddress(addresses.EnrolledProposalFactory));
});

test('new, custom and default factories expose and recheck the same optimistic policy', { timeout: 90_000 }, async t => {
  const { client, addresses, page, wait, press, rpcUrl } = await openLaunch(t, 'optimistic');
  const [account, treasury] = await client.getAddresses();
  const processing = page.getByLabel('Ballot processing');
  const tabulation = page.getByLabel('Tabulation period (blocks)');
  const ready = page.locator('input[name=receiptFactory]');
  const nonce = () => client.getTransactionCount({ address: account });
  await processing.selectOption('optimistic');
  for (const [name, value] of Object.entries({ collateral: addresses.MiniMeToken, assertionBond: '80', challengeBond: '25',
    reviewBlocks: '3599', responseBlocks: '3601', treasury })) await page.locator('input[name=' + name + ']').fill(value);
  const before = await nonce();
  await tabulation.fill('2');
  await press('Deploy optimistic factory');
  const tooShort = /Set the tabulation period to at least 3 blocks for an optimistic tally/;
  await expect(page.getByRole('alert')).toContainText(tooShort, wait);
  assert.equal(await nonce(), before);
  await tabulation.fill('3');

  // Inconsistent RPC data must stop verification even if the implementation address is unchanged.
  let mismatch = true;
  const selector = toFunctionSelector('challengeBond()');
  await page.route(rpcUrl, route => {
    const { id, method, params } = route.request().postDataJSON();
    if (mismatch && method === 'eth_call' && params[0].data === selector) {
      return route.fulfill({ json: { jsonrpc: '2.0', id, result: toHex(26n, { size: 32 }) } });
    }
    return route.continue();
  });
  await press('Deploy optimistic factory');
  await expect(page.getByRole('alert')).toContainText(/does not match the selected dispute policy/i, wait);
  await expect(ready).toHaveValue('');
  mismatch = false;
  await press('Verify deployed factory');
  await expect(ready).toHaveValue(/^0x[0-9a-f]{40}$/i, wait);
  assert.equal(await nonce(), before + 1);
  const factory = getAddress(await ready.inputValue());
  const model = getAddress(await page.locator('input[name=receiptModel]').inputValue());
  async function review(expected: Address) {
    await press('Review sub-democracy');
    const value = (label: string) => page.locator('.review').getByText(label, { exact: true }).locator('+ dd');
    await expect(value('Proposal factory')).toHaveText(expected, wait);
    await expect(page.locator('.review')).toContainText('An incorrect tally can authorize execution if nobody challenges it.');
    await expect(page.locator('.review')).toContainText('monitoring for both approval and veto');
    await expect(value('Proposal implementation')).toHaveText(model);
    await expect(value('Dispute collateral')).toHaveText(addresses.MiniMeToken);
    await expect(value('Assertion / challenge bonds (base units)')).toHaveText('80 / 25');
    await expect(value('Challenge / response windows (blocks)')).toHaveText('3599 / 3601');
    await expect(value('Dispute treasury')).toHaveText(getAddress(treasury));
  }
  await review(factory);
  await processing.selectOption('custom');
  await page.getByLabel('Proposal factory address').fill(factory);
  await tabulation.fill('2');
  await press('Review sub-democracy');
  await expect(page.getByRole('alert')).toContainText(tooShort, wait);
  await expect(page.locator('.review')).toHaveCount(0);
  await tabulation.fill('3');
  await review(factory);

  const hash = await client.writeContract({ address: addresses.ProposalFactory, account, abi: parseAbi(['function setImplementation(address)']),
    functionName: 'setImplementation', args: [model] });
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  await processing.selectOption('');
  await review(addresses.ProposalFactory);
  const reviewed = await nonce();
  mismatch = true;
  await press('Create sub-democracy');
  await expect(page.getByRole('alert')).toContainText(/dispute policy changed/i, wait);
  assert.equal(await nonce(), reviewed);
  mismatch = false;
  await press('Create sub-democracy');
  await expect(page.getByRole('link', { name: 'Open sub-democracy' })).toBeVisible(wait);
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
