import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import { expect } from '@playwright/test';
import { encodeFunctionData, getAddress, parseAbi, toFunctionSelector, zeroAddress, zeroHash, type Abi, type Hex } from 'viem';
import { governance, tokenAbi, track } from '../../app/actions-ui/contracts.ts';
import { optimisticAbi, Phase } from '../../app/actions-ui/optimistic.ts';
import { packedAbi } from '../../app/actions-ui/packedInbox.ts';
import { dashboardFixture } from './fixture.ts';

test('a democracy accepts an uncontested approval, corrects a challenged veto and withdraws its ERC-20 bond credits', { timeout: 120_000 }, t => election(t, false));
test('a native-collateral dispute expires, refunds both bonds and settles by recount', { timeout: 120_000 }, t => election(t, true));

async function openElection(t: TestContext, asset: 'native' | 'token' | 'no-return', parameter = false) {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t);
  const { addresses } = deployment;
  const [voter, asserter, holder] = await client.getAddresses();
  async function deploy(name: string, args: readonly unknown[] = []) {
    const artifact = JSON.parse(await readFile('out/' + name + '.json', 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
    const hash = await client.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, account: voter, args });
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return getAddress(receipt.contractAddress!);
  }
  async function mined(tx: Promise<Hex>) {
    assert.equal((await client.waitForTransactionReceipt({ hash: await tx })).status, 'success');
  }
  async function mineTo(height: bigint) {
    const head = await client.getBlockNumber();
    if (head < height) await client.mine({ blocks: Number(height - head) });
  }
  const verifier = await deploy('PackedProposal.t.sol/JournalFixture');
  const collateral = asset === 'no-return' ? await deploy('SeparateBond.t.sol/NoReturnBondToken', [voter, zeroAddress]) : addresses.MiniMeToken;
  const image = await client.readContract({ address: verifier, abi: parseAbi(['function IMAGE() view returns(bytes32)']), functionName: 'IMAGE' });
  const mint = { address: addresses.TestStatusNetwork, abi: parseAbi(['function mint(uint256)']), functionName: 'mint' } as const;
  for (const who of [voter, asserter]) await mined(client.writeContract({ ...mint, account: who, args: [1_000n], gas: 300_000n }));
  const wallet = await browser.newContext();
  await installWallet(wallet);
  const page = await wallet.newPage();
  await page.route('**/31337.json', route => route.fulfill({ json: { ...deployment, tallyImageId: image,
    addresses: { ...addresses, TallyVerifier: verifier } } }));
  const wait = { timeout: 15_000 };
  page.setDefaultTimeout(wait.timeout);
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const panel = (name: string) => page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const bonded = page.getByRole('group', { name: 'Optimistic tally', exact: true });
  await page.goto(url + '/#/democracy/' + addresses.Democracy);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click();
  await page.getByLabel('Democracy name').fill('Optimistic council');
  await page.getByLabel('Ballot processing').selectOption('optimistic');
  for (const [name, value] of Object.entries({ collateral: asset === 'native' ? '' : collateral, assertionBond: '100', challengeBond: '20',
    reviewBlocks: '14', responseBlocks: '8', treasury: holder })) await page.locator('input[name=' + name + ']').fill(value);
  await press('Deploy optimistic factory');
  await expect(page.locator('input[name=receiptFactory]')).toHaveValue(/^0x[0-9a-f]{40}$/i, wait);
  await page.locator('select[name=quorum]').selectOption('2');
  await page.locator('input[name=stake]').fill('0');
  await press('Review sub-democracy');
  await press('Create sub-democracy');
  await page.getByRole('link', { name: 'Open sub-democracy' }).click();
  await page.getByRole('link', { name: 'New proposal' }).first().click();
  if (parameter) {
    await page.getByLabel('Proposal name').fill('Choose the grant amount');
    await page.getByLabel('Action', { exact: true }).selectOption('parameter');
    await page.getByLabel('Destination contract').fill(addresses.TestStatusNetwork);
    await page.getByLabel('Function selector').fill(toFunctionSelector('mint(uint256)'));
    await page.getByLabel('Allowed values').fill('17\n42');
  } else {
    await page.getByLabel('Proposal name').fill('Set a community allowance');
    await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced');
    await page.getByLabel('Destination contract').fill(addresses.MiniMeToken);
    await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [holder, 1n] }));
  }
  await press('Review proposal');
  await press('Submit proposal');
  const link = page.getByRole('link', { name: 'Open proposal' });
  const approval = getAddress((await link.getAttribute('href'))!.split('/').at(-1)!);
  const [event] = await client.getContractEvents({ abi: governance, eventName: 'ProposalCreated', args: { approval },
    fromBlock: BigInt(deployment.deploymentBlock), strict: true });
  const veto = event.args.veto;
  const start = await client.readContract({ address: approval, abi: packedAbi, functionName: 'blockStart' });
  await mineTo(start);
  await mined(client.writeContract({ address: approval, abi: packedAbi, functionName: 'enroll', args: [[holder]], account: voter, gas: 300_000n }));
  const close = await client.readContract({ address: veto, abi: packedAbi, functionName: 'voteBlockEnd' });
  return { client, collateral, voter, asserter, holder, mined, mineTo, page, wait, press, panel, bonded, link, approval, veto, close, democracy: event.address };
}

test('a no-return bond token supports preapproval, clearing a partial allowance and posting a tally', { timeout: 120_000 }, async t => {
  const { client, collateral, voter, mineTo, page, wait, press, bonded, link, approval, close } = await openElection(t, 'no-return');
  const allowance = () => client.readContract({ address: collateral, abi: tokenAbi, functionName: 'allowance', args: [voter, approval] });
  await link.click();
  await expect(page.getByRole('button', { name: 'Vote approve' })).toBeEnabled(wait);
  await bonded.getByText('Prepare to challenge', { exact: true }).click();
  await press('Approve challenge bond in advance');
  await expect(bonded.getByRole('status')).toHaveText('Dispute bond allowance approved.', wait);
  assert.equal(await allowance(), 20n);
  await mineTo(close + 1n);
  await press('Clear previous dispute allowance');
  await expect(bonded.getByRole('status')).toHaveText('Previous dispute bond allowance cleared.', wait);
  assert.equal(await allowance(), 0n);
  await press('Approve dispute bond');
  await expect(bonded.getByRole('status')).toHaveText('Dispute bond allowance approved.', wait);
  assert.equal(await allowance(), 100n);
  for (const input of await bonded.locator('input[name^=total]').all()) await input.fill('0');
  await page.getByLabel('Evidence location').fill('ipfs://empty-tally');
  await press('Post bonded tally');
  await expect(bonded.getByText('Assertion under review', { exact: true })).toBeVisible(wait);
  assert.equal(await allowance(), 0n);
});

test('preapproval requires a possible assertion and respects a closing hash pinned on the last block', { timeout: 120_000 }, async t => {
  const { client, voter, mined, mineTo, page, wait, bonded, link, approval, veto, close } = await openElection(t, 'token');
  const prepare = bonded.getByText('Prepare to challenge', { exact: true });
  const approve = bonded.getByRole('button', { name: 'Approve dispute bond' });
  const approvalClose = await client.readContract({ address: approval, abi: packedAbi, functionName: 'voteBlockEnd' });
  await mineTo(approvalClose + 255n);
  await link.click();
  // Another participant can still assert in the next block. A separate approval and assertion no longer fit.
  await expect(bonded.getByRole('button', { name: 'Resolve with complete recount' })).toBeVisible(wait);
  await expect(prepare).toBeVisible(wait);
  await expect(approve).toHaveCount(0);
  await mineTo(close + 255n);
  await mined(client.writeContract({ address: veto, abi: packedAbi, functionName: 'pinSnapshot', account: voter, gas: 300_000n }));
  assert.equal(await client.getBlockNumber(), close + 256n);
  assert.equal(await client.readContract({ address: approval, abi: packedAbi, functionName: 'snapshotHash' }), zeroHash);
  await expect(bonded.getByText('Snapshot unavailable · recount required')).toBeVisible(wait);
  await expect(prepare).toHaveCount(0, wait);
  await page.getByLabel('Ballot track').selectOption('veto');
  await expect(prepare).toBeVisible(wait);
  await expect(approve).toBeEnabled(wait);
  const recovery = await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'recoveryBlock' });
  await mineTo(recovery - 14n - 8n - 1n);
  await expect(bonded.getByText('Posting closed · proof or recount required')).toBeVisible(wait);
  await expect(prepare).toHaveCount(0, wait);
  await expect(approve).toHaveCount(0);
});

test('a challenged option can pay out after the parent settles as rejected', { timeout: 120_000 }, async t => {
  const { client, voter, asserter, holder, mined, mineTo, page, wait, press, bonded, link, approval, veto, close, democracy } =
    await openElection(t, 'native', true);
  const [, [option]] = await client.readContract({ address: democracy, abi: governance, functionName: 'parameterChoices', args: [approval] });
  await mined(client.writeContract({ address: option, abi: packedAbi, functionName: 'enroll', args: [[voter]], account: voter }));
  await mineTo(close + 1n);
  await mined(client.writeContract({ address: option, abi: packedAbi, functionName: 'pinSnapshot', account: voter }));
  await mined(client.writeContract({ address: approval, abi: packedAbi, functionName: 'countHolders', args: [[holder]], account: voter }));
  await mineTo(await client.readContract({ address: veto, abi: track, functionName: 'tabulationBlockEnd' }) + 1n);
  for (const address of [approval, veto]) {
    await mined(client.writeContract({ address, abi: track, functionName: 'finalize', account: voter }));
  }
  const dispute = { address: option, abi: optimisticAbi } as const;
  await mined(client.writeContract({ ...dispute, functionName: 'assertTally', args: [[1000n, 0n, 0n, 0n, 1000n], 'ipfs://option', asserter],
    account: asserter, value: 100n, gas: 1_000_000n }));
  const id = await client.readContract({ ...dispute, functionName: 'claimId' });
  await mined(client.writeContract({ ...dispute, functionName: 'challengeTally', args: [id, voter], account: voter, value: 20n }));
  await link.click();
  await press('Settle proposal');
  await expect(page.locator('.section-title .pill')).toHaveText('Rejected', wait);
  const select = page.getByLabel('Ballot track');
  await select.selectOption('option-0');
  await expect(bonded.getByText('Assertion challenged', { exact: true })).toBeVisible(wait);
  await expect(page.getByRole('button', { name: 'Settle proposal' })).toBeDisabled();
  await page.getByText('Portable signed ballots', { exact: true }).click();
  await press('Count closing weight');
  await press('Resolve with complete recount');
  await expect(bonded.getByText('On-chain recount accepted', { exact: true })).toBeVisible(wait);
  assert.equal(await client.readContract({ ...dispute, functionName: 'credits', args: [voter] }), 70n);
  await press('Withdraw bond credit');
  await expect(bonded.getByText('Bond credit withdrawn.')).toBeVisible(wait);
  await select.selectOption('option-1');
  await expect(bonded).toBeVisible(wait);
  await expect(bonded.getByRole('button', { name: 'Post bonded tally' })).toHaveCount(0);
});

async function election(t: TestContext, native: boolean) {
  const { client, collateral, voter, asserter, holder, mined, mineTo, page, wait, press, panel, bonded, link, approval, veto, close } =
    await openElection(t, native ? 'native' : 'token');
  await mineTo(close + 1n);
  await link.click();
  for (const [label, value] of [['Approve', '9'], ['Reject', '0'], ['Conflict', '0'], ['Unrepresented', '0'], ['Eligible weight', '9']]) {
    await page.getByLabel(label + ' total', { exact: true }).fill(value);
  }
  await page.getByLabel('Evidence location').fill('ipfs://approval-evidence');
  if (!native) await press('Approve dispute bond');
  await press('Post bonded tally');
  await expect(panel('Approval').getByText('Assertion under review', { exact: true })).toBeVisible(wait);
  await expect(panel('Veto').getByText('Awaiting tally', { exact: true })).toBeVisible(wait);
  await expect(bonded.getByText('ipfs://approval-evidence')).toBeVisible();
  await expect(bonded.locator('dt', { hasText: 'Dispute treasury' }).locator('+ dd')).toHaveText(getAddress(holder));
  await expect(bonded.locator('dt', { hasText: 'Assertion reviewer' }).locator('+ dd')).toHaveText(getAddress(voter));
  assert.equal(await client.readContract({ address: approval, abi: track, functionName: 'results', args: [2] }), 0n);
  await page.getByLabel('Ballot track').selectOption('veto');
  if (!native) {
    await page.getByText('Prepare to challenge', { exact: true }).click();
    await press('Approve challenge bond in advance');
    await expect(bonded.getByRole('status').filter({ hasText: 'Dispute bond allowance approved.' })).toBeVisible(wait);
    await mined(client.writeContract({ address: collateral, abi: tokenAbi, account: asserter, functionName: 'approve', args: [veto, 100n], gas: 300_000n }));
  }
  await mined(client.writeContract({ address: veto, abi: optimisticAbi, account: asserter, functionName: 'assertTally',
    args: [[3n, 0n, 0n, 0n, 3n], 'ipfs://veto-evidence', asserter], value: native ? 100n : 0n, gas: 1_000_000n }));
  const lastChallenge = await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'reviewEnd' });
  if (!native) await mineTo(lastChallenge - 1n);
  await press('Post bonded challenge');
  await expect(panel('Veto').getByText('Assertion challenged', { exact: true })).toBeVisible(wait);
  await expect(bonded.locator('dt', { hasText: 'Challenge reviewer' }).locator('+ dd')).toHaveText(getAddress(voter));
  if (!native) assert.equal(await client.getBlockNumber(), lastChallenge);
  if (native) {
    const responseEnd = await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'responseEnd' });
    await mineTo(responseEnd);
    await press('Discard expired assertion');
    await expect(panel('Veto').getByText('Proof or recount required', { exact: true })).toBeVisible(wait);
    assert.equal(await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'credits', args: [asserter] }), 100n);
  }
  await press('Resolve with complete recount');
  await expect(panel('Veto').getByText('On-chain recount accepted', { exact: true })).toBeVisible(wait);
  assert.equal(await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'credits', args: [voter] }), native ? 20n : 70n);
  const deadline = await client.readContract({ address: approval, abi: optimisticAbi, functionName: 'reviewEnd' });
  const vetoEnd = await client.readContract({ address: veto, abi: track, functionName: 'tabulationBlockEnd' });
  await mineTo(deadline > vetoEnd ? deadline : vetoEnd);
  await page.getByLabel('Ballot track').selectOption('approval');
  await press('Finalize track');
  await expect(panel('Approval').getByText('Accepted after review', { exact: true })).toBeVisible(wait);
  await expect(panel('Approval').getByText('Asserted eligible weight', { exact: true })).toBeVisible();
  await expect(panel('Approval').getByText('Counted weight', { exact: true })).toHaveCount(0);
  assert.equal(await client.readContract({ address: approval, abi: optimisticAbi, functionName: 'phase' }), Phase.Accepted);
  await page.getByLabel('Ballot track').selectOption('veto');
  await press('Finalize track');
  await expect(panel('Veto').getByText('Rejected', { exact: true })).toBeVisible(wait);
  await press('Settle proposal');
  await expect(page.getByText('Executed', { exact: true })).toBeVisible(wait);
  await page.getByLabel('Ballot track').selectOption('approval');
  await press('Withdraw bond credit');
  await expect(bonded.getByRole('status').filter({ hasText: 'Bond credit withdrawn.' })).toBeVisible(wait);
  assert.equal(await client.readContract({ address: approval, abi: optimisticAbi, functionName: 'credits', args: [voter] }), 0n);
  await page.getByLabel('Ballot track').selectOption('veto');
  await press('Withdraw bond credit');
  await expect(bonded.getByRole('status').filter({ hasText: 'Bond credit withdrawn.' })).toBeVisible(wait);
  assert.equal(await client.readContract({ address: veto, abi: optimisticAbi, functionName: 'credits', args: [voter] }), 0n);
}
