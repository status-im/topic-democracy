import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { encodeFunctionData, getAddress, getAbiItem, toFunctionSelector } from 'viem';
import { governance, tokenAbi } from '../../app/actions-ui/contracts.ts';
import { dashboardFixture } from './fixture.ts';

const wait = { timeout: 15_000 };

async function openForm(t: TestContext) {
  const { browser, url, rpcUrl, client, deployment: { addresses, publishUrl }, installWallet } = await dashboardFixture(t);
  const [account, other] = await client.getAddresses();
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  page.setDefaultTimeout(wait.timeout);
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Proposal review');
  await page.getByLabel('Start delay (blocks)').fill('3');
  await press('Review sub-democracy');
  await press('Create sub-democracy');
  const link = page.getByRole('link', { name: 'Open sub-democracy' });
  const child = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  await link.click();
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  await page.getByLabel('Proposal name').fill('Authorize an allowance');
  await page.getByLabel('Action', { exact: true }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(addresses.MiniMeToken);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [other, 1n] }));
  const selector = toFunctionSelector(getAbiItem({ abi: governance, name: 'newProposalWithManifest' }));
  const requests: [string, string | undefined][] = [];
  page.on('request', request => {
    if (request.url() !== rpcUrl + '/' || request.method() !== 'POST') return;
    const { method, params } = request.postDataJSON();
    if (params?.[0]?.to?.toLowerCase() === child.toLowerCase() && params[0].data?.startsWith(selector)) {
      requests.push([method, params[1]]);
    }
  });
  return { account, client, page, press, publishUrl, requests };
}

test('a manual start that expires while publishing is rejected before the wallet signs', { timeout: 90_000 }, async t => {
  const { account, client, page, press, publishUrl, requests } = await openForm(t);
  const start = page.getByLabel('Voting start block (optional)');
  const head = await client.getBlockNumber();
  await start.fill(String(head + 4n));
  await press('Review proposal');
  await expect(page.getByRole('button', { name: 'Submit proposal' })).toBeEnabled(wait);
  const nonce = await client.getTransactionCount({ address: account });
  await page.route(publishUrl, async route => {
    await client.mine({ blocks: 1 });
    await route.continue();
  }, { times: 1 });
  await press('Submit proposal');
  await expect(page.getByRole('alert')).toBeVisible(wait);
  assert.equal(await client.getTransactionCount({ address: account }), nonce);
  await expect(page.getByRole('alert')).toContainText('Choose a later voting start block.');
  assert.deepEqual(requests, []);

  await start.fill(String(head + 5n));
  await press('Review proposal');
  await press('Submit proposal');
  await expect(page.getByRole('link', { name: 'Open proposal' })).toBeVisible(wait);
  assert.deepEqual(requests, [['eth_call', 'pending'], ['eth_estimateGas', 'pending'], ['eth_sendTransaction', undefined]]);
});
