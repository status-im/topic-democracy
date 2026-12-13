import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { encodeFunctionData, getAddress, getAbiItem, parseAbi, toFunctionSelector, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { governance, tokenAbi } from '../../app/actions-ui/contracts.ts';
import { dashboardFixture } from './fixture.ts';

const wait = { timeout: 15_000 };

async function openForm(t: TestContext, separateBond = false) {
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
  let bond: Address = zeroAddress;
  if (separateBond) {
    const artifact = JSON.parse(await readFile('out/SeparateBond.t.sol/NoReturnBondToken.json', 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const hash = await client.deployContract({ account, abi: artifact.abi, bytecode: artifact.bytecode.object, args: [account, zeroAddress] });
    bond = (await client.waitForTransactionReceipt({ hash })).contractAddress!;
    await page.getByLabel('Proposal bond asset').selectOption('separate');
    await page.getByLabel('ERC-20 bond token address').fill(bond);
    await page.getByLabel('Stake in base units').fill('5');
  }
  await press('Review sub-democracy');
  await press('Create sub-democracy');
  const link = page.getByRole('link', { name: 'Open sub-democracy' });
  const child = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  if (separateBond) {
    const hash = await client.writeContract({ account, address: bond, abi: tokenAbi, functionName: 'approve', args: [child, 2n] });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  await link.click();
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  await page.getByLabel('Proposal name').fill('Authorize an allowance');
  await page.getByLabel('Action', { exact: true }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(addresses.MiniMeToken);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [other, 1n] }));
  const selector = toFunctionSelector(getAbiItem({ abi: governance, name: separateBond ? 'newProposalWithBond' : 'newProposalWithManifest' }));
  const requests: [string, string | undefined][] = [];
  page.on('request', request => {
    if (request.url() !== rpcUrl + '/' || request.method() !== 'POST') return;
    const { method, params } = request.postDataJSON();
    if (params?.[0]?.to?.toLowerCase() === child.toLowerCase() && params[0].data?.startsWith(selector)) {
      requests.push([method, params[1]]);
    }
  });
  return { account, addresses, client, page, press, publishUrl, requests, child, bond };
}

test('changing either proposal implementation during publication requires a new review', { timeout: 90_000 }, async t => {
  const { account, addresses, client, page, press, publishUrl, requests } = await openForm(t);
  const abi = parseAbi(['function base() view returns (address)', 'function setImplementation(address)']);
  const current = addresses.ProposalFactory;
  const selected = addresses.EnrolledProposalFactory;
  const enrolled = await client.readContract({ address: selected, abi, functionName: 'base' });
  async function rotate(address: Address, model: Address) {
    const hash = await client.writeContract({ address, abi, functionName: 'setImplementation', account, args: [model] });
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success');
  }
  async function expectBlocked(address: Address, model: Address) {
    await press('Review proposal');
    await expect(page.getByRole('button', { name: 'Submit proposal' })).toBeEnabled(wait);
    await page.route(publishUrl, async route => {
      await rotate(address, model);
      await route.continue();
    }, { times: 1 });
    await press('Submit proposal');
    const opened = page.getByRole('link', { name: 'Open proposal' });
    await expect(page.getByRole('alert').or(opened)).toBeVisible(wait);
    assert.deepEqual(requests, []);
    await expect(page.getByRole('alert')).toContainText(/implementation changed/i);
    await expect(opened).toHaveCount(0);
  }
  await expectBlocked(current, enrolled);
  await rotate(current, addresses.Proposal);
  await page.getByLabel('Action', { exact: true }).selectOption('topic');
  await page.getByLabel('New topic name').fill('Local rules');
  await page.getByText('Initial permission and pinned topic manifest', { exact: true }).click();
  await page.getByLabel('Proposal factory address').fill(selected);
  await expectBlocked(selected, addresses.Proposal);
  await press('Review proposal');
  await press('Submit proposal');
  await expect(page.getByRole('link', { name: 'Open proposal' })).toBeVisible(wait);
});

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

test('the dashboard clears a partial stake allowance and funds escrow with a no-return token', { timeout: 90_000 }, async t => {
  const { account, client, page, press, requests, child, bond } = await openForm(t, true);
  const allowance = () => client.readContract({ address: bond, abi: tokenAbi, functionName: 'allowance', args: [account, child] });
  assert.equal(await allowance(), 2n);
  await press('Review proposal');
  await press('Clear previous stake allowance');
  await expect(page.getByText('Previous allowance cleared.')).toBeVisible(wait);
  assert.equal(await allowance(), 0n);
  await press('Approve stake allowance');
  await expect(page.getByText('Stake allowance confirmed.')).toBeVisible(wait);
  assert.equal(await allowance(), 5n);
  await press('Submit proposal');
  await expect(page.getByRole('link', { name: 'Open proposal' })).toBeVisible(wait);
  assert.deepEqual(requests, [['eth_call', 'pending'], ['eth_estimateGas', 'pending'], ['eth_sendTransaction', undefined]]);
  assert.equal(await allowance(), 0n);
  const abi = parseAbi(['function stakeEscrow() view returns (address)', 'function balanceOf(address) view returns (uint256)']);
  const escrow = await client.readContract({ address: child, abi, functionName: 'stakeEscrow' });
  assert.equal(await client.readContract({ address: bond, abi, functionName: 'balanceOf', args: [escrow] }), 5n);
});
