import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { encodeFunctionData, getAddress, parseAbi, toFunctionSelector, zeroAddress, zeroHash, type Abi, type Hex } from 'viem';
import { storageWeightAbi } from '../../app/actions-ui/erc20Proof.ts';
import { makeFile } from '../../app/actions-ui/ballotFiles.ts';
import { packedAbi } from '../../app/actions-ui/packedInbox.ts';
import { ballot } from '../../utils/signedVote.ts';
import { dashboardFixture, waitForContractRead } from './fixture.ts';

test('the dashboard enrolls a regular ERC-20 holder, checks a sponsored ballot receipt, proves the snapshot and counts the packed vote',
  { timeout: 120_000 }, t => runPackedDashboard(t, false));
test('simple majority with a complete ERC-20 electorate requires a closing supply proof before the dashboard can finalize',
  { timeout: 120_000 }, t => runPackedDashboard(t, true));

async function prepareERC20Proposal(t: TestContext, mode: 'whole' | 'enrolled' | 'claims') {
  const whole = mode === 'whole';
  const { browser, url, client, rpcUrl, manifest: { addresses }, installWallet } = await dashboardFixture(t);
  const [relayer, holder] = await client.getAddresses();
  async function deploy(name: string, args: readonly unknown[] = []) {
    const artifact = JSON.parse(await readFile(`out/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const hash = await client.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, account: relayer, args });
    return (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  }
  const token = await deploy('TestToken');
  const abi = parseAbi(['function mint(uint256)', 'function approve(address,uint256) returns (bool)', 'function token() view returns (address)',
    'function blockStart() view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
    'function results(uint8) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
  const minted = await client.writeContract({ address: token, abi, functionName: 'mint', args: [100n], account: holder });
  assert.equal((await client.waitForTransactionReceipt({ hash: minted })).status, 'success');
  const context = await browser.newContext();
  await installWallet(context);
  const page = await context.newPage();
  const wait = { timeout: 18_000 };
  page.setDefaultTimeout(wait.timeout);
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  async function advance(block: bigint) {
    const current = await client.getBlockNumber();
    if (current < block) await client.mine({ blocks: Number(block - current) });
  }
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Ordinary token community');
  await page.getByRole('combobox', { name: /^Voting asset/ }).selectOption('erc20');
  await page.getByLabel('ERC-20 token address').fill(token);
  await page.getByLabel('Balances mapping slot').fill('1');
  await page.getByLabel('Total supply slot').fill('0');
  if (mode === 'enrolled') {
    // The connected wallet has no tokens, so even an unused mapping slot would read as its apparent balance.
    await page.getByLabel('Balances mapping slot').fill('7');
    const nonce = await client.getTransactionCount({ address: relayer });
    await press('Find or deploy ERC-20 adapter');
    await expect(page.getByRole('alert')).toContainText('positive token balance', wait);
    assert.equal(await client.getTransactionCount({ address: relayer }), nonce);
    await page.getByLabel('Balances mapping slot').fill('1');
  }
  await page.getByLabel('Sample holder address').fill(holder);
  await press('Find or deploy ERC-20 adapter');
  await expect(page.getByRole('status').filter({ hasText: 'ERC-20 voting adapter ready' })).toBeVisible(wait);
  await page.getByRole('combobox', { name: /^Quorum/ }).selectOption(whole ? '2' : '1');
  if (whole) {
    const adapter = await client.readContract({ address: addresses.ERC20StorageWeightFactory, abi: parseAbi(['function adapterFor(address,uint256,uint256) view returns (address)']),
      functionName: 'adapterFor', args: [token, 1n, 0n] });
    const factory = await deploy('PackedProposalFactory', [adapter, zeroAddress, zeroHash]);
    await page.getByLabel('Ballot processing').selectOption('custom');
    await page.getByLabel('Proposal factory address').fill(factory);
  } else if (mode === 'enrolled') {
    await page.getByLabel('Ballot processing').selectOption(addresses.EnrolledProposalFactory);
  } else {
    await page.getByLabel('Start delay (blocks)').fill('8');
    await page.getByLabel('Tabulation period (blocks)').fill('3');
    await press('Review sub-democracy');
    await expect(page.getByRole('alert')).toContainText('at least 4 blocks', wait);
    await expect(page.getByRole('button', { name: 'Create sub-democracy' })).toHaveCount(0);
  }
  await page.getByLabel('Tabulation period (blocks)').fill(mode === 'claims' ? '4' : '1');
  await press('Review sub-democracy');
  await press('Create sub-democracy');
  const childLink = page.getByRole('link', { name: 'Open sub-democracy' });
  await expect(childLink).toBeVisible(wait);
  const child = getAddress((await childLink.getAttribute('href'))!.split('/').at(-1)!);
  const adapter = await client.readContract({ address: child, abi, functionName: 'token' });
  assert.equal(await client.readContract({ address: adapter, abi: storageWeightAbi, functionName: 'asset' }), getAddress(token));
  await childLink.click();
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  await page.getByLabel('Proposal name').fill('Authorize an allowance');
  await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced');
  await page.getByLabel('Destination contract').fill(token);
  await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi, functionName: 'approve', args: [relayer, 1n] }));
  await press('Review proposal');
  await press('Submit proposal');
  const proposalLink = page.getByRole('link', { name: 'Open proposal' });
  await expect(proposalLink).toBeVisible(wait);
  const proposal = getAddress((await proposalLink.getAttribute('href'))!.split('/').at(-1)!);
  return { client, rpcUrl, relayer, holder, page, wait, press, advance, token, abi, child, adapter, proposalLink, proposal };
}

test('an unused ERC-20 claims veto expires after its snapshot window and the approved action executes',
  { timeout: 120_000 }, async t => {
    const { client, rpcUrl, relayer, holder, page, wait, press, advance, token, child, adapter, proposalLink, proposal } =
      await prepareERC20Proposal(t, 'claims');
    const abi = parseAbi(['function voteDirect(uint8)', 'function blockStart() view returns (uint256)',
      'function voteBlockEnd() view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
      'function delegation() view returns (address)', 'function delegate(address)', 'function cachedDelegateOf(address) view returns (address)',
      'function pinBlock(uint256)', 'error BlockHashUnavailable()',
      'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)']);
    const [created] = await client.getContractEvents({ address: child, abi, eventName: 'ProposalCreated', fromBlock: 0n, strict: true });
    assert.equal(created.args.approval, proposal);
    const veto = created.args.veto;
    const close = await client.readContract({ address: proposal, abi, functionName: 'voteBlockEnd' });
    const vetoClose = await client.readContract({ address: veto, abi, functionName: 'voteBlockEnd' });
    assert.equal(vetoClose, close + 8n);
    const delegation = await client.readContract({ address: proposal, abi, functionName: 'delegation' });
    const choice = await client.writeContract({ address: delegation, abi, functionName: 'delegate', args: [holder], account: relayer });
    assert.equal((await client.waitForTransactionReceipt({ hash: choice })).status, 'success');
    await advance(await client.readContract({ address: proposal, abi, functionName: 'blockStart' }));
    // A pending vote can move the head after advance reads it, consuming the last tabulation block.
    const vote = await client.writeContract({ address: proposal, abi, functionName: 'voteDirect', args: [2], account: holder });
    assert.equal((await client.waitForTransactionReceipt({ hash: vote })).status, 'success');
    await advance(close + 1n);
    assert.equal(await client.getBlockNumber(), close + 1n);
    const cached = encodeFunctionData({ abi, functionName: 'cachedDelegateOf', args: [relayer] });
    await Promise.all([waitForContractRead(page, rpcUrl, proposal, cached), proposalLink.click()]);
    const approval = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Approval', exact: true }) });
    await expect(approval.getByText('Your effective voter')).toBeVisible(wait);
    await expect(approval.getByText(getAddress(holder), { exact: true })).toBeVisible(wait);
    await page.getByLabel('Voter or token holder').fill(holder);
    await press('Prove ERC-20 balance');
    await expect(page.getByRole('status').filter({ hasText: /balance for.*100 base units/ })).toBeVisible(wait);
    await press('Tabulate direct vote');
    await expect(page.getByText('Direct vote tabulated.')).toBeVisible(wait);
    assert.equal(await client.getBlockNumber(), close + 4n);
    await expect(page.getByText('Tally pending', { exact: true })).toBeVisible(wait);
    await expect(page.getByRole('button', { name: 'Finalize track' })).toBeDisabled(wait);
    await press('Prove ERC-20 supply');
    await expect(page.getByRole('status').filter({ hasText: /supply proven.*100 base units/ })).toBeVisible(wait);
    await press('Finalize track');
    await expect(page.getByText('Approved', { exact: true })).toBeVisible(wait);
    await page.getByLabel('Ballot track').selectOption('veto');
    await advance(vetoClose + 4n);
    await expect(page.getByRole('button', { name: 'Finalize track' })).toBeEnabled(wait);
    await expect(page.getByRole('button', { name: 'Prove ERC-20 supply' })).toHaveCount(0);
    await advance(vetoClose + 257n);
    await assert.rejects(client.simulateContract({ address: adapter, abi, functionName: 'pinBlock', args: [vetoClose], account: relayer }), /BlockHashUnavailable/);
    await expect(page.getByText('Ready to finalize', { exact: true })).toBeVisible(wait);
    await expect(page.getByRole('button', { name: 'Prove ERC-20 supply' })).toHaveCount(0);
    await press('Finalize track');
    await expect(page.getByText('Rejected', { exact: true })).toBeVisible(wait);
    await press('Settle proposal');
    await expect.poll(() => client.readContract({ address: token, abi, functionName: 'allowance', args: [child, relayer] }), wait).toBe(1n);
  });

async function runPackedDashboard(t: TestContext, whole: boolean) {
  const { client, rpcUrl, relayer, holder, page, wait, press, advance, token, abi, child, adapter, proposalLink, proposal } =
    await prepareERC20Proposal(t, whole ? 'whole' : 'enrolled');
  if (whole) {
    const stepsSelector = toFunctionSelector('STEPS_PER_HOLDER()');
    let unavailable: Hex | undefined = toFunctionSelector('enrollmentRequired()');
    await page.route(rpcUrl, route => {
      const request = route.request().postDataJSON();
      if (request.method === 'eth_call' && request.params[0].to?.toLowerCase() === proposal.toLowerCase()) {
        if (unavailable && request.params[0].data === unavailable) return route.fulfill({ status: 503, body: 'Temporary RPC outage' });
        // Older packed tracks have countHolders but no configurable step limit.
        if (request.params[0].data === stepsSelector) return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: '0x' } });
      }
      return route.continue();
    });
    await proposalLink.click();
    const approval = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Approval', exact: true }) });
    const height = await client.getBlockNumber();
    for (const next of [stepsSelector, undefined]) {
      await expect(approval.getByRole('status')).toContainText(/HTTP request failed/i, wait);
      await expect(page.getByRole('button', { name: 'Vote approve' })).toHaveCount(0);
      unavailable = next;
      await approval.getByRole('button', { name: 'Retry track lookup' }).click();
    }
    await expect(approval.getByText('Complete token electorate')).toBeVisible(wait);
    assert.equal(await client.getBlockNumber(), height);
  } else {
    const selector = toFunctionSelector('unfinishedCancellationBlock(address)');
    let unavailable = true;
    await page.route(rpcUrl, route => {
      const request = route.request().postDataJSON();
      if (unavailable && request.method === 'eth_call' && request.params[0].data.startsWith(selector)) {
        return route.fulfill({ status: 503, body: 'Temporary RPC outage' });
      }
      return route.continue();
    });
    await proposalLink.click();
    await expect(page.getByText('The cancellation deadline could not be read.')).toBeVisible(wait);
    unavailable = false;
    await press('Retry cancellation lookup');
    await expect(page.getByRole('button', { name: 'Cancel unfinished proposal' })).toBeVisible(wait);
  }
  await advance(await client.readContract({ address: proposal, abi, functionName: 'blockStart' }));
  await page.getByText('Portable signed ballots', { exact: true }).click();
  await page.getByLabel('Holder address', { exact: true }).fill(holder);
  if (!whole) {
    await page.getByLabel('Holder address', { exact: true }).fill(zeroAddress);
    await press('Enroll holder');
    await expect.poll(() => client.readContract({ address: proposal, abi: parseAbi(['function enrolled(address) view returns (bool)']),
      functionName: 'enrolled', args: [zeroAddress] }), wait).toBe(true);
    await page.getByLabel('Holder address', { exact: true }).fill(holder);
    await press('Enroll holder');
    await expect(page.getByRole('status').filter({ hasText: 'Holder enrolled for this track' })).toBeVisible(wait);
  }
  const signature = await client.signTypedData({ account: holder, ...ballot(31337, proposal, 2) });
  const file = makeFile(31337, proposal, [{ voter: holder, choice: 2, signature }]);
  await page.getByLabel('Import ballot files').setInputFiles({ name: 'vote.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  await press('Publish ballots to inbox');
  await expect(page.getByRole('status').filter({ hasText: /inbox batch 0/ })).toBeVisible(wait);
  const publishedAt = await client.getBlockNumber();
  const receipt = page.getByRole('status').filter({ hasText: 'batch 0, record 0, at block ' + publishedAt + '.' });
  await client.mine({ blocks: 2 });
  await press('Check ballot inclusion');
  await expect(receipt).toBeVisible(wait);
  await press('Clear batch');
  await page.getByLabel('Import ballot files').setInputFiles({ name: 'original-vote.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  await expect(page.getByLabel('Inbox batch position (optional)')).toHaveValue('', wait);
  await press('Check ballot inclusion');
  await expect(receipt).toBeVisible(wait);
  const close = await client.readContract({ address: proposal, abi, functionName: 'voteBlockEnd' });
  await advance(close);
  const transfer = await client.writeContract({ address: token, abi, functionName: 'transfer', args: [relayer, 95n], account: holder });
  assert.equal((await client.waitForTransactionReceipt({ hash: transfer })).status, 'success');
  const mint = await client.writeContract({ address: token, abi, functionName: 'mint', args: [900n], account: relayer });
  assert.equal((await client.waitForTransactionReceipt({ hash: mint })).status, 'success');
  await page.getByLabel('Voter or token holder').fill(holder);
  const supplyProof = page.getByRole('button', { name: 'Prove ERC-20 supply', exact: true });
  await expect(supplyProof).toBeEnabled(wait);
  await expect(page.getByText('Precompute a long delegation chain')).toHaveCount(0);
  const approvalPanel = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Approval', exact: true }) });
  await expect(approvalPanel.getByText('Snapshot pending')).toBeVisible(wait);
  await expect(approvalPanel.getByText('Your effective voter')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Find effective voter' })).toHaveCount(0);
  await press('Prove ERC-20 balance');
  await expect(page.getByRole('status').filter({ hasText: /balance for.*100 base units/ })).toBeVisible(wait);
  await press('Process next 64 records');
  await expect(page.getByRole('status').filter({ hasText: 'Processed 1 of 1' })).toBeVisible(wait);
  await expect(page.getByRole('button', { name: 'Find effective voter' })).toBeEnabled(wait);
  await expect(approvalPanel.getByText('No delegate has voted', { exact: true })).toBeVisible(wait);
  await press('Find effective voter');
  await expect(page.getByRole('status').filter({ hasText: `Voting address ${getAddress(holder)} recorded its own ballot.` })).toBeVisible(wait);
  const steps = page.getByLabel('Delegation steps per transaction');
  if (whole) await expect(steps).toHaveCount(0);
  else {
    await expect(steps).toHaveValue('32');
    await expect(steps.locator('option')).toHaveText(['32 (default)', '8', '1']);
    await steps.selectOption('8');
  }
  await press('Count closing weight');
  await expect.poll(() => client.readContract({ address: proposal, abi, functionName: 'results', args: [2] }), wait).toBe(100n);
  const countInput = async () => (await client.getBlock({ includeTransactions: true })).transactions[0].input;
  assert.equal(await countInput(), whole
    ? encodeFunctionData({ abi: packedAbi, functionName: 'countHolders', args: [[holder]] })
    : encodeFunctionData({ abi: packedAbi, functionName: 'countHoldersWithLimit', args: [[holder], 8n] }));
  if (!whole) {
    await page.getByLabel('Voter or token holder').fill(zeroAddress);
    await press('Prove ERC-20 balance');
    await expect(page.getByRole('status').filter({ hasText: 'balance for ' + zeroAddress + ' proven at block ' + close + ' (0 base units)' })).toBeVisible(wait);
    await page.getByLabel('Holder address', { exact: true }).fill(zeroAddress);
    await steps.selectOption('32');
    await press('Count closing weight');
    await expect.poll(() => client.readContract({ address: proposal, abi: parseAbi(['function counted(address) view returns (bool)']),
      functionName: 'counted', args: [zeroAddress] }), wait).toBe(true);
    assert.equal(await countInput(), encodeFunctionData({ abi: packedAbi, functionName: 'countHolders', args: [[zeroAddress]] }));
    const tabulated = encodeFunctionData({ abi: packedAbi, functionName: 'tabulated', args: [zeroAddress] });
    await Promise.all([
      waitForContractRead(page, rpcUrl, proposal, tabulated),
      press('Find effective voter')
    ]);
    await expect(page.getByRole('status').filter({ hasText: 'No delegate has voted.' })).toBeVisible(wait);
  }
  if (whole) {
    await advance(close + 45n);
    await expect(page.getByText('Tally pending', { exact: true }).first()).toBeVisible(wait);
    await expect(page.getByRole('button', { name: 'Finalize track', exact: true })).toBeDisabled(wait);
  }
  await supplyProof.click();
  await expect(page.getByRole('status').filter({ hasText: /supply proven.*100 base units/ })).toBeVisible(wait);
  assert.equal(await client.readContract({ address: adapter, abi: storageWeightAbi, functionName: 'totalSupplyAt', args: [close] }), 100n);
  if (whole) {
    await press('Finalize track');
    await expect(page.locator('article').filter({ has: page.getByRole('heading', { name: 'Approval', exact: true }) }).getByText('Approved', { exact: true })).toBeVisible(wait);
    return;
  }
  const recovery = parseAbi(['function unfinishedCancellationBlock(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)']);
  const earliest = await client.readContract({ address: child, abi: recovery, functionName: 'unfinishedCancellationBlock', args: [proposal] });
  const cancel = page.getByRole('button', { name: 'Cancel unfinished proposal', exact: true });
  await expect(cancel).toBeDisabled(wait);
  await advance(earliest);
  await expect(cancel).toBeEnabled(wait);
  await cancel.click();
  await expect(page.getByText('Cancelled with unfinished tally', { exact: true })).toBeVisible(wait);
  assert.equal(await client.readContract({ address: token, abi: recovery, functionName: 'allowance', args: [child, relayer] }), 0n);
  assert.equal(await client.readContract({ address: child, abi: recovery, functionName: 'unfinishedCancellationBlock', args: [proposal] }), 0n);
}
