import assert from 'node:assert/strict';
import test from 'node:test';
import { expect } from '@playwright/test';
import { concatHex, getAbiItem, getAddress, parseAbi, parseEventLogs, toFunctionSelector, toHex, zeroHash } from 'viem';
import { governance, track } from '../../app/actions-ui/contracts.ts';
import { createManifestStore } from '../../storage/manifest.ts';
import { dashboardFixture } from './fixture.ts';

test('voters review the possible calls and settle only the winning parameter', { timeout: 120_000 }, async t => {
  const { url, browser, client, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [account] = await client.getAddresses();
  const democracy = addresses.Democracy;
  const destination = addresses.TestStatusNetwork;
  const signature = 'mint(uint256)';
  const selector = toFunctionSelector(signature);
  const abi = parseAbi(['function mint(uint256)', 'function balanceOf(address) view returns (uint256)']);
  const hash = await client.writeContract({ address: destination, abi, functionName: 'mint', args: [100n], account, gas: 300_000n });
  assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const wait = { timeout: 15_000 };
  page.setDefaultTimeout(wait.timeout);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  async function advance(target: bigint) {
    const block = await client.getBlockNumber();
    if (target > block) await client.mine({ blocks: Number(target - block) });
  }
  await page.goto(url + '/#/democracy/' + democracy + '/new');
  await button('Connect wallet').first().click();
  await page.getByLabel('Proposal name').fill('Choose the community grant');
  await page.getByLabel('Action', { exact: true }).selectOption('parameter');
  await page.getByLabel('Destination contract').fill(account);
  await page.getByLabel('Function signature claim').fill(signature);
  await page.getByLabel('Allowed values').fill('17\n42');
  await button('Review proposal').click();
  await expect(page.getByRole('alert')).toContainText('must be a deployed contract', wait);
  await page.getByLabel('Destination contract').fill(destination);
  await button('Review proposal').click();
  const values = [17, 42].map(n => toHex(n, { size: 32 }));
  await expect(page.locator('.review li code')).toHaveText(values.map(value => concatHex([selector, value])), wait);
  await button('Submit proposal').click();
  const link = page.getByRole('link', { name: 'Open proposal' });
  const approval = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  const [event] = await client.getLogs({ address: democracy, event: getAbiItem({ abi: governance, name: 'ProposalCreated' }),
    args: { approval }, fromBlock: 0n, strict: true });
  const [published, choices] = await client.readContract({ address: democracy, abi: governance, functionName: 'parameterChoices', args: [approval] });
  assert.deepEqual(published, values);
  await advance(await client.readContract({ address: approval, abi: track, functionName: 'blockStart' }));
  await link.click();
  await expect(page.getByRole('heading', { name: 'Choose the community grant' })).toBeVisible(wait);
  const select = page.getByLabel('Ballot track');
  for (const role of ['approval', 'option-1']) {
    await select.selectOption(role);
    await button('Vote approve').click();
    await expect(page.getByText('Approval vote recorded.')).toBeVisible(wait);
  }
  await advance(await client.readContract({ address: approval, abi: track, functionName: 'voteBlockEnd' }) + 1n);
  for (const role of ['option-1', 'approval']) {
    await select.selectOption(role);
    await button('Tabulate direct vote').click();
    await expect(page.getByText('Direct vote tabulated.')).toBeVisible(wait);
  }
  await advance(await client.readContract({ address: event.args.veto, abi: track, functionName: 'tabulationBlockEnd' }) + 1n);
  for (const address of [approval, event.args.veto, choices[1]]) {
    const hash = await client.writeContract({ address, abi: track, functionName: 'finalize', account });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  await expect(page.getByText('Waiting for all parameter results.')).toBeVisible(wait);
  await expect(button('Settle proposal')).toBeDisabled();
  await select.selectOption('option-0');
  await button('Finalize track').click();
  await expect(page.getByText(/Winning value for option 2/)).toBeVisible(wait);
  await button('Settle proposal').click();
  await expect(page.getByText('Executed value')).toBeVisible(wait);
  await page.reload();
  await expect(page.locator('dt').filter({ hasText: 'Executed value' }).locator('+ dd')).toHaveText(values[1], wait);
  assert.equal(await client.readContract({ address: addresses.MiniMeToken, abi, functionName: 'balanceOf', args: [democracy] }), 42n);
});

test('a replacement proposal resets the ballot batch and cannot reuse signatures for different values', { timeout: 120_000 }, async t => {
  const { url, browser, client, deployment, installWallet } = await dashboardFixture(t);
  const [account] = await client.getAddresses();
  const { Democracy: democracy, TestStatusNetwork: destination, MiniMeToken: bond } = deployment.addresses;
  const data = toFunctionSelector('mint(uint256)');
  const store = createManifestStore(deployment);
  const start = await client.getBlockNumber() + 6n;
  const prepare = async (title: string, amounts: number[]) => {
    const values = amounts.map(n => toHex(n, { size: 32 }));
    const { digest } = await store.publish({ version: 1, kind: 'proposal', chainId: 31337, title, description: '',
      context: { democracy }, action: { topic: zeroHash, destination, data, values, signature: 'mint(uint256)' } });
    return async () => {
      const hash = await client.writeContract({ account, address: democracy, abi: governance, functionName: 'newParameterProposal',
        args: [zeroHash, destination, data, values, start, digest, bond], gas: 4_000_000n });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, 'success');
      const { approval, veto } = parseEventLogs({ abi: governance, eventName: 'ProposalCreated', logs: receipt.logs })[0].args;
      const [, options] = await client.readContract({ address: democracy, abi: governance, functionName: 'parameterChoices', args: [approval] });
      return { approval, veto, options };
    };
  };
  const original = await prepare('Original grant', [17, 42]);
  const replacement = await prepare('Replacement grant', [17, 42]);
  const reordered = await prepare('Reordered grant', [42, 17]);
  const snapshot = await client.snapshot();
  const tracks = await original();
  await client.mine({ blocks: 5 });
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(url + '/#/democracy/' + democracy + '/proposal/' + tracks.approval);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  const select = page.getByLabel('Ballot track');
  await select.selectOption('option-0');
  await page.getByText('Portable signed ballots', { exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Sign ballot file' }).click();
  const signed = await (await download).path();
  await expect(page.getByText('1 distinct ballots')).toBeVisible({ timeout: 15_000 });
  await select.selectOption('option-1');
  await expect(page.getByText('1 distinct ballots')).toHaveCount(0);
  await select.selectOption('option-0');
  await expect(page.getByText('1 distinct ballots')).toBeVisible();

  await client.revert({ id: snapshot });
  const second = await client.snapshot();
  assert.deepEqual(await replacement(), tracks);
  await client.mine({ blocks: 6 });
  await expect(page.getByRole('heading', { name: 'Replacement grant' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('1 distinct ballots')).toHaveCount(0);
  await expect(select).toHaveValue('approval');
  await select.selectOption('option-0');
  await expect(page.locator('.ballot-exchange')).toBeVisible();
  await expect(page.getByText('1 distinct ballots')).toHaveCount(0);

  await client.revert({ id: second });
  const changed = await reordered();
  await client.mine({ blocks: 7 });
  assert.notEqual(changed.approval, tracks.approval);
  assert.notEqual(changed.veto, tracks.veto);
  for (const option of changed.options) assert.ok(!tracks.options.includes(option));
  await page.goto(url + '/#/democracy/' + democracy + '/proposal/' + changed.approval);
  await expect(page.getByRole('heading', { name: 'Reordered grant' })).toBeVisible({ timeout: 15_000 });
  await select.selectOption('option-0');
  await page.getByText('Portable signed ballots', { exact: true }).click();
  await page.getByLabel('Import ballot files').setInputFiles(signed);
  await expect(page.locator('.ballot-exchange [role="alert"]')).toContainText('must match');
  await expect(page.getByText('1 distinct ballots')).toHaveCount(0);
});
