import assert from 'node:assert/strict';
import test from 'node:test';
import { expect } from '@playwright/test';
import { concatHex, getAbiItem, getAddress, parseAbi, toFunctionSelector, toHex } from 'viem';
import { governance, track } from '../../app/actions-ui/contracts.ts';
import { dashboardFixture } from './fixture.ts';

test('voters review the possible calls and settle only the winning parameter', { timeout: 120_000 }, async t => {
  const { url, browser, client, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [account] = await client.getAddresses();
  const democracy = addresses.Democracy;
  const destination = addresses.TestStatusNetwork;
  const selector = toFunctionSelector('mint(uint256)');
  const abi = parseAbi(['function mint(uint256)', 'function balanceOf(address) view returns (uint256)',
    'function parameterChoices(address) view returns (bytes32[],address[])']);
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
  await page.getByLabel('Function selector').fill(selector);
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
  const [published, choices] = await client.readContract({ address: democracy, abi, functionName: 'parameterChoices', args: [approval] });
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
