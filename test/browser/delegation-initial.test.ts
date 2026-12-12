import assert from 'node:assert/strict';
import test from 'node:test';
import { expect } from '@playwright/test';
import { getAddress, parseAbi, toFunctionSelector, zeroHash, type Address } from 'viem';
import { delegation } from '../../app/actions-ui/contracts.ts';
import { dashboardFixture } from './fixture.ts';

const topic = parseAbi([
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
]);
const selector = toFunctionSelector('delegatedToAt(address,uint256)');
const wait = { timeout: 12_000 };

test('delegation batches are checked against the directory block before display', { timeout: 90_000 }, async t => {
  const { url, rpcUrl, browser, client, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [account, first, replacement] = await client.getAddresses();
  const { approveDelegation, vetoDelegation } = await client.readContract({
    address: addresses.Democracy, abi: topic, functionName: 'topicInfo', args: [zeroHash],
  });
  async function delegate(address: Address, to: Address) {
    const hash = await client.writeContract({ account, address, abi: delegation, functionName: 'delegate', args: [to] });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  const context = await browser.newContext();
  await installWallet(context);
  async function openList() {
    const page = await context.newPage();
    await page.goto(url + '/#/delegations');
    await expect(page.getByText('Root topic', { exact: true })).toBeVisible(wait);
    return page;
  }

  await t.test('a fork between the first approval and veto reads cannot publish mixed choices', async () => {
    const id = await client.snapshot();
    await delegate(approveDelegation, first);
    const page = await openList();
    let approvalRead = false, checked = false, refreshing = false;
    let releaseVeto!: () => void, releasePoll!: () => void;
    const veto = new Promise<void>(resolve => { releaseVeto = resolve; });
    const poll = new Promise<void>(resolve => { releasePoll = resolve; });
    await page.route(rpcUrl + '*', async route => {
      const body = route.request().method() === 'POST' && route.request().postDataJSON();
      if (body.method === 'eth_getBlockByNumber') {
        if (body.params[0] === 'latest') { refreshing = true; await poll; }
        else checked = true;
      }
      if (body.method === 'eth_call' && body.params[0].data.startsWith(selector)) {
        if (getAddress(body.params[0].to) === approveDelegation) {
          await route.fulfill({ response: await route.fetch() });
          approvalRead = true;
          return;
        }
        await veto;
      }
      await route.continue();
    });
    try {
      await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
      await expect.poll(() => approvalRead, wait).toBe(true);
      await client.revert({ id });
      await delegate(vetoDelegation, replacement);
      releaseVeto();
      await expect.poll(() => checked && refreshing, wait).toBe(true);
      await expect(page.getByTitle(getAddress(first))).toHaveCount(0);
      await expect(page.getByTitle(getAddress(replacement))).toHaveCount(0);
      await expect(page.getByText('Syncing with the network…')).toBeVisible();
    } finally { releaseVeto(); releasePoll(); }
    await expect(page.getByTitle(getAddress(replacement))).toBeVisible(wait);
    await expect(page.getByTitle(getAddress(first))).toHaveCount(0);
    await page.close();
  });

  await t.test('a missing block header recovers without a new block and preserves earlier verified choices', async () => {
    await delegate(approveDelegation, first);
    const page = await openList();
    let fail = true, reads = 0, failures = 0;
    await page.route(rpcUrl + '*', async route => {
      const body = route.request().method() === 'POST' && route.request().postDataJSON();
      if (body.method === 'eth_call' && body.params[0].data.startsWith(selector)) reads++;
      if (fail && reads >= 2 && body.method === 'eth_getBlockByNumber' && body.params[0] !== 'latest') {
        failures++;
        return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: null }, headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      await route.continue();
    });
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    const warning = page.getByText(/Some delegation contracts could not be read/);
    await expect(warning).toBeVisible(wait);
    await expect(page.getByTitle(getAddress(first))).toHaveCount(0);
    fail = false;
    await expect(page.getByTitle(getAddress(first))).toBeVisible(wait);
    await expect(warning).toHaveCount(0);

    fail = true;
    reads = failures = 0;
    await delegate(approveDelegation, account);
    await expect.poll(() => failures, wait).toBeGreaterThan(0);
    await expect(page.getByTitle(getAddress(first))).toBeVisible();
    fail = false;
    await expect(page.getByText(/Approval · Own account/)).toBeVisible(wait);
    await expect(page.getByTitle(getAddress(first))).toHaveCount(0);
  });
});
