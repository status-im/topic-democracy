import test from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, toFunctionSelector, zeroHash } from 'viem';
import type { Address, Hash } from 'viem';
import { dashboardFixture } from './fixture.ts';

const abi = parseAbi([
  'function mint(uint256)', 'function blockStart() view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)', 'function voteDirect(uint8)', 'function tabulateDirect(address)',
  'function finalize()', 'function executeProposal(address) returns (bool,bytes)', 'function isTopicAllowed(bytes32,address,bytes) view returns (bool)',
  'function delegatedTo(address) view returns (address)', 'function controller() view returns (address)'
]);
const created = parseAbiItem('event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)');
const topicCreated = parseAbiItem('event TopicCreated(bytes32 indexed topic,bytes32 indexed parent,bytes32 manifestHash)');

test('guided topic and permission proposals execute and standalone delegation can be reused', { timeout: 160_000 }, async t => {
  const { url, browser, client, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [account, steward] = await client.getAddresses();
  const democracy = addresses.Democracy;
  const mined = async (tx: Promise<Hash>) => {
    const receipt = await client.waitForTransactionReceipt({ hash: await tx });
    assert.equal(receipt.status, 'success'); return receipt;
  };
  async function advance(target: bigint) {
    const block = await client.getBlockNumber();
    if (target > block) await client.mine({ blocks: Number(target - block) });
  }
  async function pass(approval: Address) {
    const [event] = await client.getLogs({ address: democracy, event: created, args: { approval }, fromBlock: 0n, strict: true });
    const window = (addr: Address, name: 'blockStart' | 'voteBlockEnd' | 'tabulationBlockEnd') =>
      client.readContract({ abi, address: addr, functionName: name });
    await advance(await window(approval, 'blockStart'));
    await mined(client.writeContract({ address: approval, abi, functionName: 'voteDirect', args: [2], account }));
    await advance(await window(approval, 'voteBlockEnd') + 1n);
    await mined(client.writeContract({ address: approval, abi, functionName: 'tabulateDirect', args: [account], account }));
    await advance(await window(event.args.veto, 'tabulationBlockEnd') + 1n);
    for (const address of [approval, event.args.veto]) await mined(client.writeContract({ address, abi, functionName: 'finalize', account }));
    return mined(client.writeContract({ address: democracy, abi, functionName: 'executeProposal', args: [approval], account }));
  }
  await mined(client.writeContract({ address: addresses.TestStatusNetwork, abi, functionName: 'mint', args: [100n], account, gas: 300_000n }));
  const ctx = await browser.newContext();
  await installWallet(ctx);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15_000);
  const root = url + '/#/democracy/' + democracy;
  await page.goto(root);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Manage delegation' }).first().click();
  await page.getByText('Create a standalone delegation', { exact: true }).click();
  await page.getByLabel('Default delegate (optional)').fill(steward);
  await page.getByRole('button', { name: 'Create delegation', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Standalone delegation created.' })).toBeVisible();
  const standalone = getAddress(await page.getByLabel('Contract address', { exact: true }).inputValue());
  assert.equal(await client.readContract({ address: standalone, abi, functionName: 'controller' }), getAddress(account));
  await page.getByLabel('Delegate address').fill(steward);
  await page.getByRole('button', { name: 'Update delegation', exact: true }).click();
  await expect.poll(() => client.readContract({ address: standalone, abi, functionName: 'delegatedTo', args: [account] })).toBe(getAddress(steward));
  await page.goto(root + '/new');
  await page.getByLabel('Proposal name').fill('Establish treasury');
  await page.getByLabel('New topic name').fill('Treasury');
  await page.getByText('Initial permission and pinned topic manifest', { exact: true }).click();
  const selector = toFunctionSelector('approve(address,uint256)');
  await page.getByLabel('Permission destination').fill(addresses.MiniMeToken);
  await page.getByLabel('Allowed function selector').fill(selector);
  async function propose() {
    await page.getByRole('button', { name: 'Review proposal' }).click();
    await expect(page.getByText('Successful from the democracy address')).toBeVisible();
    await page.getByRole('button', { name: 'Submit proposal' }).click();
    const link = page.getByRole('link', { name: 'Open proposal' });
    await expect(link).toBeVisible({ timeout: 15_000 });
    return getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  }
  const execution = await pass(await propose());
  const [topic] = await client.getLogs({ address: democracy, event: topicCreated, blockHash: execution.blockHash, strict: true });
  assert.equal(topic.args.parent, zeroHash);
  assert.notEqual(topic.args.manifestHash, zeroHash);
  const allowed = () => client.readContract({ address: democracy, abi, functionName: 'isTopicAllowed', args: [topic.args.topic, addresses.MiniMeToken, selector] });
  assert.equal(await allowed(), true);

  await page.goto(root);
  await expect(page.getByText('Treasury', { exact: true })).toBeVisible({ timeout: 16_000 });
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  await page.getByLabel('Proposal name').fill('Revoke treasury approval');
  await page.getByLabel('Action', { exact: true }).selectOption('allowance');
  await page.getByLabel('Target topic').selectOption(topic.args.topic);
  await page.getByLabel('Permission destination').fill(addresses.MiniMeToken);
  await page.getByLabel('Allowed function selector').fill(selector);
  await page.getByLabel('Permission', { exact: true }).selectOption('false');
  await pass(await propose());
  assert.equal(await allowed(), false);

  // A separate governance action may replace the topic factory after the review.
  await page.goto(root + '/new');
  await page.getByLabel('Proposal name').fill('Change root factory');
  await page.getByLabel('Action', { exact: true }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(democracy);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({
    abi: parseAbi(['function setProposalFactory(bytes32,address)']), functionName: 'setProposalFactory',
    args: [zeroHash, addresses.EnrolledProposalFactory]
  }));
  const replacement = await propose();
  await page.getByLabel('Proposal name').fill('Another proposal');
  await page.getByRole('button', { name: 'Review proposal' }).click();
  await expect(page.getByRole('button', { name: 'Submit proposal' })).toBeEnabled();
  await pass(replacement);
  const nonce = await client.getTransactionCount({ address: account });
  await page.getByRole('button', { name: 'Submit proposal' }).click();
  const opened = page.getByRole('link', { name: 'Open proposal' });
  await expect(page.getByRole('alert').or(opened)).toBeVisible();
  assert.equal(await client.getTransactionCount({ address: account }), nonce);
  await expect(page.getByRole('alert')).toContainText(/topic factory changed/i);
});
