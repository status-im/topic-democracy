import assert from 'node:assert/strict';
import test from 'node:test';
import { expect, type Route } from '@playwright/test';
import { getAddress, parseAbi, toFunctionSelector, zeroHash, type Address } from 'viem';
import { delegation } from '../../app/actions-ui/contracts.ts';
import { dashboardFixture } from './fixture.ts';

const topic = parseAbi([
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
]);
const selector = toFunctionSelector('delegatedToAt(address,uint256)');
const wait = { timeout: 12_000 };

test('delegation list refreshes on a replacement chain and after partial reads', { timeout: 90_000 }, async t => {
  const { url, rpcUrl, browser, client, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [account, first, replacement] = await client.getAddresses();
  const { approveDelegation } = await client.readContract({
    address: addresses.Democracy, abi: topic, functionName: 'topicInfo', args: [zeroHash],
  });
  async function delegate(to: Address) {
    const hash = await client.writeContract({ account, address: approveDelegation, abi: delegation,
      functionName: 'delegate', args: [to] });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  const context = await browser.newContext();
  await installWallet(context);
  async function openList(intercept: (route: Route, approval: boolean) => Promise<void>) {
    const page = await context.newPage();
    await page.route(rpcUrl + '*', route => {
      const body = route.request().method() === 'POST' && route.request().postDataJSON();
      if (body.method !== 'eth_call' || !body.params[0].data.startsWith(selector)) return route.continue();
      return intercept(route, getAddress(body.params[0].to) === approveDelegation);
    });
    await page.goto(url + '/#/delegations');
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    return page;
  }

  await t.test('discards the previous choice while reading a taller replacement chain', async () => {
    const id = await client.snapshot();
    await delegate(first);
    let pause = false, pending = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const page = await openList(async (route, approval) => {
      if (pause && approval) { pending = true; await gate; }
      await route.continue();
    });
    await expect(page.getByTitle(getAddress(first))).toBeVisible(wait);
    pause = true;
    await client.revert({ id });
    await delegate(replacement);
    await client.mine({ blocks: 1 });
    try {
      await expect.poll(() => pending, wait).toBe(true);
      await expect(page.getByTitle(getAddress(first))).toHaveCount(0);
      await expect(page.getByText('Syncing with the network…')).toBeVisible();
    } finally { release(); }
    await expect(page.getByTitle(getAddress(replacement))).toBeVisible(wait);
    await page.close();
  });

  await t.test('retries only the failed choice without a new block', async () => {
    await delegate(first);
    const head = await client.getBlockNumber();
    let fail = true, vetoReads = 0;
    const page = await openList(async (route, approval) => {
      if (!approval) vetoReads++;
      if (approval && fail) return route.fulfill({
        json: { jsonrpc: '2.0', id: route.request().postDataJSON().id, result: '0x' },
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
      await route.continue();
    });
    const warning = page.getByText(/Some delegation contracts could not be read/);
    await expect(warning).toBeVisible(wait);
    fail = false;
    await expect(page.getByTitle(getAddress(first))).toBeVisible(wait);
    await expect(warning).toHaveCount(0);
    assert.equal(vetoReads, 1);
    assert.equal(await client.getBlockNumber(), head);
    await page.close();
  });

  await t.test('does not combine a retry with data from a replaced block at the same height', async () => {
    const id = await client.snapshot();
    await delegate(account);
    let reads = 0;
    const page = await openList(async (route, approval) => {
      if (approval && ++reads === 1) return route.fulfill({
        json: { jsonrpc: '2.0', id: route.request().postDataJSON().id, result: '0x' },
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
      await route.continue();
    });
    await expect(page.getByText(/Some delegation contracts could not be read/)).toBeVisible(wait);
    // Hold the regular poll so the retry runs before the directory sees the reorganization.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(rpcUrl + '*', async route => {
      const body = route.request().method() === 'POST' && route.request().postDataJSON();
      if (body.method === 'eth_getBlockByNumber' && body.params[0] === 'latest') await gate;
      await route.fallback();
    });
    try {
      await client.revert({ id });
      await delegate(replacement);
      await expect.poll(() => reads, wait).toBe(2);
      await expect(page.getByText('Syncing with the network…')).toBeVisible();
      await expect(page.getByTitle(getAddress(replacement))).toHaveCount(0);
    } finally { release(); }
    await expect(page.getByTitle(getAddress(replacement))).toBeVisible(wait);
  });
});
