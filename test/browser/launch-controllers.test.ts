import assert from 'node:assert/strict';
import test from 'node:test';
import { expect } from '@playwright/test';
import { getAddress, parseAbi, parseEventLogs, toFunctionSelector, zeroAddress } from 'viem';
import { dashboardFixture } from './fixture.ts';

test('launch review identifies both reused controllers and detects changes before submission', { timeout: 90_000 }, async t => {
  const { browser, url, rpcUrl, client, deployment: { addresses }, installWallet } = await dashboardFixture(t);
  const [deployer, owner] = await client.getAddresses();
  const abi = parseAbi(['function createDelegation(address,address,address) returns (address)',
    'event InstanceCreated(address instance)', 'function changeController(address)']);
  const hash = await client.writeContract({ address: addresses.DelegationFactory, abi, functionName: 'createDelegation',
    args: [zeroAddress, owner, zeroAddress], account: deployer });
  const receipt = await client.waitForTransactionReceipt({ hash });
  const approval = parseEventLogs({ abi, eventName: 'InstanceCreated', logs: receipt.logs })[0].args.instance;

  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const wait = { timeout: 15_000 };
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Delegation review');
  const group = page.getByRole('group', { name: 'Approval delegation', exact: true });
  await group.getByLabel('Delegation source').selectOption('custom');
  await group.getByLabel('Source contract address').fill(approval);
  await press('Review sub-democracy');
  const approvalRow = page.locator('.review dt:text-is("Approval") + dd');
  const vetoRow = page.locator('.review dt:text-is("Veto") + dd');
  await expect(approvalRow).toContainText(approval, wait);
  await expect(approvalRow).toContainText(getAddress(owner));
  await expect(vetoRow).toContainText(getAddress(addresses.Democracy));

  const revoke = await client.writeContract({ address: approval, abi, functionName: 'changeController', args: [zeroAddress], account: owner });
  assert.equal((await client.waitForTransactionReceipt({ hash: revoke })).status, 'success');
  const nonce = await client.getTransactionCount({ address: deployer });
  await press('Create sub-democracy');
  await expect(page.getByRole('alert').filter({ hasText: 'Delegation control changed' })).toBeVisible(wait);
  assert.equal(await client.getTransactionCount({ address: deployer }), nonce);
  await press('Review sub-democracy');
  await expect(approvalRow).toContainText('No controller is set.', wait);

  // An optional controller getter can also be absent on a custom delegation.
  const selector = toFunctionSelector('controller()');
  await page.route(rpcUrl, route => {
    const request = route.request().postDataJSON();
    if (request.method === 'eth_call' && request.params[0].data === selector && request.params[0].to.toLowerCase() === approval.toLowerCase()) {
      return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: '0x' } });
    }
    return route.continue();
  });
  await press('Review sub-democracy');
  await expect(approvalRow).toContainText('Controller unavailable.', wait);
  await expect(vetoRow).toContainText(getAddress(addresses.Democracy));
});
