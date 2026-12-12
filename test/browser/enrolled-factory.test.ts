import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { expect, type Route } from '@playwright/test';
import { createPublicClient, getAddress, http, keccak256, parseAbi, parseEventLogs, toFunctionSelector, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { proveERC20Weight } from '../../app/actions-ui/erc20Proof.ts';
import type { SubmitProof } from '../../app/actions-ui/proofSnapshot.ts';
import { dashboardFixture } from './fixture.ts';

test('a wallet deploys a source-pinned enrolled receipt factory and launches a native ETH sub-democracy with it', { timeout: 120_000 }, t => launch(t, false));
test('a wallet launches a reviewed complete-electorate ERC-20 democracy whose passive holders count without enrolling', { timeout: 120_000 }, t => launch(t, true));

async function launch(t: TestContext, whole: boolean) {
  const { browser, url, rpcUrl, client, deployment, installWallet } = await dashboardFixture(t);
  const [deployer, holder] = await client.getAddresses();
  // The form needs a deployed verifier to pin. Real receipt verification is exercised by prover/tests.
  async function deploy(artifactPath: string) {
    const artifact = JSON.parse(await readFile(artifactPath, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const tx = await client.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, account: deployer });
    return getAddress((await client.waitForTransactionReceipt({ hash: tx })).contractAddress!);
  }
  const verifier = await deploy('out/PackedProposal.t.sol/JournalFixture.json');
  const abi = parseAbi(['function IMAGE() view returns (bytes32)', 'function base() view returns (address)', 'function controller() view returns (address)',
    'function pinnedSource() view returns (address)', 'function enrollmentRequired() view returns (bool)', 'function verifier() view returns (address)',
    'function imageId() view returns (bytes32)', 'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))']);
  const imageId = await client.readContract({ address: verifier, abi, functionName: 'IMAGE' });
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  await page.route('**/31337.json', route => route.fulfill({ json: { ...deployment, tallyImageId: imageId, addresses: { ...deployment.addresses, TallyVerifier: verifier } } }));
  const wait = { timeout: 20_000 };
  page.setDefaultTimeout(wait.timeout);
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await page.goto(url + '/#/democracy/' + deployment.addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill(whole ? 'Community of all token holders' : 'Ether community with proven enrollment');
  const asset = page.getByRole('combobox', { name: /^Voting asset/ });
  await asset.selectOption('native');
  const processing = page.getByLabel('Ballot processing');
  await expect(processing.locator('option[value=whole]')).toHaveCount(0);
  let source: Address = getAddress(deployment.addresses.NativeETHWeight);
  if (whole) {
    const token = await deploy('out/TestToken.sol/TestToken.json');
    const minted = await client.writeContract({ address: token, abi: parseAbi(['function mint(uint256)']), functionName: 'mint', args: [100n], account: holder });
    assert.equal((await client.waitForTransactionReceipt({ hash: minted })).status, 'success');
    await asset.selectOption('erc20');
    const wrapped = await deploy('out/WrappedLedgerFixture.sol/WrappedLedgerFixture.json');
    const accounting = page.getByLabel('Token accounting');
    await accounting.selectOption('weth9');
    await page.getByLabel('ERC-20 token address').fill(wrapped);
    await page.getByLabel('Reviewed runtime code hash').fill(keccak256((await client.getCode({ address: wrapped }))!));
    await press('Find or deploy ERC-20 adapter');
    await expect(page.getByRole('status').filter({ hasText: 'ERC-20 voting adapter ready' })).toBeVisible(wait);
    await press('Review sub-democracy');
    await expect(page.locator('.review').getByText(wrapped, { exact: true })).toBeVisible(wait);
    await expect(processing.locator('option[value=whole]')).toHaveCount(0);
    // A delayed check on the previous form must not supply the adapter for a new asset.
    let pending: Route | undefined;
    await page.route(rpcUrl, route => {
      const request = route.request().postDataJSON();
      if (request.method === 'eth_call' && request.params[0].data === toFunctionSelector('supplyFromAccountBalance()')) pending = route;
      else return route.continue();
    });
    await press('Find or deploy ERC-20 adapter');
    await expect.poll(() => !!pending, wait).toBe(true);
    await asset.selectOption('native');
    await asset.selectOption('erc20');
    await page.getByLabel('ERC-20 token address').fill(token);
    await page.getByLabel('Balances mapping slot').fill('1');
    await page.getByLabel('Total supply slot').fill('0');
    await page.getByLabel('Sample holder address').fill(holder);
    const response = page.waitForResponse(r => r.request() === pending!.request());
    await pending!.continue();
    await (await response).finished();
    await page.unroute(rpcUrl);
    await press('Review sub-democracy');
    await expect(page.getByRole('alert').filter({ hasText: 'before reviewing the democracy' })).toBeVisible(wait);
    // Retry the same deployed adapter without changing the inputs, even on a stationary chain.
    const failed = new Set<string>();
    let unavailable = toFunctionSelector('asset()');
    await page.route(rpcUrl, route => {
      const request = route.request().postDataJSON();
      if (request.method === 'eth_call' && request.params[0].data.startsWith(unavailable)) {
        failed.add(unavailable);
        return route.fulfill({ status: 503, body: 'Temporary RPC outage' });
      }
      return route.continue();
    });
    const retry = page.getByRole('alert').filter({ hasText: /could not check the ERC-20 electorate/i });
    await press('Find or deploy ERC-20 adapter');
    await expect(retry).toBeVisible(wait);
    await expect(processing.locator('option[value=whole]')).toHaveCount(0);
    const nonce = await client.getTransactionCount({ address: deployer });
    unavailable = toFunctionSelector('totalSupplyAt(uint256)');
    await press('Find or deploy ERC-20 adapter');
    await expect(retry).toBeVisible(wait);
    await expect(processing.locator('option[value=whole]')).toHaveCount(0);
    await expect.poll(() => failed.size, wait).toBe(2);
    await expect(retry).toBeVisible(wait);
    await page.unroute(rpcUrl);
    await press('Find or deploy ERC-20 adapter');
    await processing.selectOption('whole');
    await expect(retry).toHaveCount(0);
    assert.equal(await client.getTransactionCount({ address: deployer }), nonce);
    const button = page.getByRole('button', { name: 'Deploy complete-electorate factory' });
    await expect(button).toBeDisabled();
    await page.getByRole('checkbox', { name: /sum of all holder balances/ }).check();
    await button.click();
    const approval = page.getByRole('group', { name: 'Approval delegation', exact: true });
    await approval.getByLabel('Trust relationship').selectOption('specialize');
    await approval.getByLabel('Default delegate (optional)').fill(deployer);
    source = await client.readContract({ address: deployment.addresses.ERC20StorageWeightFactory,
      abi: parseAbi(['function adapterFor(address,uint256,uint256) view returns(address)']), functionName: 'adapterFor', args: [token, 1n, 0n] });
  } else {
    await processing.selectOption('receipt');
    await press('Review sub-democracy');
    await expect(page.getByRole('alert').filter({ hasText: 'Prepare the enrolled receipt factory' })).toBeVisible(wait);
    await press('Deploy enrolled receipt factory');
  }
  const ready = page.locator('input[name=receiptFactory]');
  await expect(ready).toHaveValue(/^0x[0-9a-f]{40}$/i, wait);
  const deployedAddress = await ready.inputValue();
  const factory = getAddress(deployedAddress);
  const model = await client.readContract({ address: factory, abi, functionName: 'base' });
  const read = { address: model, abi };
  assert.equal(await client.readContract({ address: factory, abi, functionName: 'controller' }), getAddress(deployer));
  assert.equal(await client.readContract({ ...read, functionName: 'pinnedSource' }), source);
  assert.equal(await client.readContract({ ...read, functionName: 'verifier' }), verifier);
  assert.equal(await client.readContract({ ...read, functionName: 'imageId' }), imageId);
  assert.equal(await client.readContract({ ...read, functionName: 'enrollmentRequired' }), !whole);
  if (whole) {
    // Checking the same inputs again must preserve the factory the wallet already paid for.
    await press('Find or deploy ERC-20 adapter');
    await expect(page.getByRole('button', { name: 'Find or deploy ERC-20 adapter' })).toBeEnabled(wait);
    await expect(processing).toHaveValue('whole');
    await expect(ready).toHaveValue(deployedAddress);
  } else {
    await asset.selectOption('parent');
    await expect(ready).toHaveValue('');
    await asset.selectOption('native');
    await expect(ready).toHaveValue(deployedAddress, wait);
  }
  await press('Review sub-democracy');
  const review = page.locator('.review');
  await expect(review.getByText(getAddress(deployer), { exact: true })).toBeVisible(wait);
  await expect(review.getByText(imageId, { exact: true })).toBeVisible(wait);
  await press('Create sub-democracy');
  const open = page.getByRole('link', { name: 'Open sub-democracy' });
  await expect(open).toBeVisible(wait);
  const child = getAddress((await open.getAttribute('href'))!.split('/').at(-1)!);
  const topic = await client.readContract({ address: child, abi, functionName: 'topicInfo', args: [zeroHash] });
  assert.equal(topic.proposalFactory, factory);
  if (!whole) return;
  const vote = parseAbi(['function createProposal(address,address,bytes32,uint256,uint256,uint256,uint8) returns(address)',
    'event InstanceCreated(address instance)', 'function voteDirect(uint8)', 'function countHolders(address[])', 'function finalize()', 'function results(uint8) view returns(uint256)',
    'function countedHolders() view returns(uint256)', 'function enrolledCount() view returns(uint256)', 'function voteBlockEnd() view returns(uint256)']);
  const start = await client.getBlockNumber() + 1n;
  const created = await client.writeContract({ address: factory, abi: vote, functionName: 'createProposal',
    args: [source, topic.approveDelegation, zeroHash, 4n, start, 4n, 2], account: deployer });
  const { logs } = await client.waitForTransactionReceipt({ hash: created });
  const [event] = parseEventLogs({ logs, abi: vote, eventName: 'InstanceCreated' });
  const track = { address: event.args.instance, abi: vote };
  const submit: SubmitProof = async call => {
    const receipt = await client.waitForTransactionReceipt({ hash: await client.writeContract({ ...call, account: deployer }) });
    assert.equal(receipt.status, 'success');
    return receipt;
  };
  await submit({ ...track, functionName: 'voteDirect', args: [2] });
  const close = await client.readContract({ ...track, functionName: 'voteBlockEnd' });
  await client.mine({ blocks: Number(close + 1n - await client.getBlockNumber()) });
  const reader = createPublicClient({ transport: http(rpcUrl), cacheTime: 0 });
  await proveERC20Weight(reader, submit, source, close, holder);
  await proveERC20Weight(reader, submit, source, close);
  await submit({ ...track, functionName: 'countHolders', args: [[holder]] });
  await submit({ ...track, functionName: 'finalize', args: [] });
  assert.equal(await client.readContract({ ...track, functionName: 'enrolledCount' }), 0n);
  assert.equal(await client.readContract({ ...track, functionName: 'countedHolders' }), 1n);
  assert.equal(await client.readContract({ ...track, functionName: 'results', args: [2] }), 100n);
}
