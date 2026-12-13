import assert from 'node:assert/strict'
import test from 'node:test'
import { expect } from '@playwright/test'
import { encodeFunctionData, formatEther, getAddress, parseAbi, parseEther } from 'viem'
import { dashboardFixture } from './fixture.ts'

const abi = parseAbi([
  'function token() view returns (address)',
  'function approve(address,uint256) returns (bool)',
  'function blockStart() view returns (uint256)',
  'function voteBlockEnd() view returns (uint256)',
  'function voteDirect(uint8)',
  'function balanceOfAt(address,uint256) view returns (uint256)',
  'function results(uint8) view returns (uint256)'
])

test('native ETH democracy proves and counts a different wallet’s closing balance from the dashboard',
  { timeout: 120_000 }, async t => {
    const { browser, url, client, manifest: { addresses }, installWallet } = await dashboardFixture(t)
    const [relayer, holder] = await client.getAddresses()
    const context = await browser.newContext()
    await installWallet(context)
    const page = await context.newPage()
    const wait = { timeout: 16_000 }
    page.setDefaultTimeout(wait.timeout)
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click()

    await page.goto(url + '/#/democracy/' + addresses.Democracy)
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click()
    await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click()
    await page.getByLabel('Democracy name').fill('Ether holders')
    await page.getByRole('combobox', { name: /^Voting asset/ }).selectOption('native')
    const stake = page.getByLabel('Stake in base units')
    await expect(stake).toHaveValue('0')
    await expect(stake).not.toBeEditable()
    const quorum = page.getByRole('combobox', { name: /^Quorum/ })
    await expect(quorum).toHaveValue('2')
    await expect(quorum.locator('option')).toHaveCount(1)
    const period = page.getByLabel('Tabulation period (blocks)')
    for (const delay of ['0', '1', '3']) {
      await period.fill(delay)
      await press('Review sub-democracy')
      await expect(page.getByRole('alert')).toContainText('at least 4 blocks', wait)
      await expect(page.getByRole('button', { name: 'Create sub-democracy' })).toHaveCount(0)
    }
    await period.fill('4')
    await press('Review sub-democracy')
    await press('Create sub-democracy')
    const openChild = page.getByRole('link', { name: 'Open sub-democracy' })
    await expect(openChild).toBeVisible(wait)
    const child = getAddress((await openChild.getAttribute('href'))!.split('/').at(-1)!)
    const nativeWeight = await client.readContract({ address: child, abi, functionName: 'token' })
    assert.equal(nativeWeight, getAddress(addresses.NativeETHWeight))

    await openChild.click()
    await page.getByRole('link', { name: 'New proposal' }).first().click()
    await page.getByLabel('Proposal name').fill('Authorize an allowance')
    await page.getByLabel('New topic name').fill('Grants')
    await period.fill('1')
    await press('Review proposal')
    await expect(page.getByRole('alert')).toContainText('at least 4 blocks', wait)
    await expect(page.getByRole('button', { name: 'Submit proposal' })).toHaveCount(0)
    await period.fill('4')
    await press('Review proposal')
    await expect(page.getByRole('button', { name: 'Submit proposal' })).toBeEnabled(wait)
    await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced')
    await page.getByLabel('Destination contract').fill(addresses.MiniMeToken)
    await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({
      abi, functionName: 'approve', args: [holder, 1n]
    }))
    await press('Review proposal')
    await press('Submit proposal')
    const openProposal = page.getByRole('link', { name: 'Open proposal' })
    await expect(openProposal).toBeVisible(wait)
    const proposal = getAddress((await openProposal.getAttribute('href'))!.split('/').at(-1)!)
    await openProposal.click()

    async function advanceTo(block: bigint) {
      const head = await client.getBlockNumber()
      if (head < block) await client.mine({ blocks: Number(block - head) })
    }
    await advanceTo(await client.readContract({ address: proposal, abi, functionName: 'blockStart' }))
    const vote = await client.writeContract({ address: proposal, abi, functionName: 'voteDirect', args: [2], account: holder })
    assert.equal((await client.waitForTransactionReceipt({ hash: vote })).status, 'success')
    const close = await client.readContract({ address: proposal, abi, functionName: 'voteBlockEnd' })
    await advanceTo(close)
    const weight = await client.getBalance({ address: holder, blockNumber: close })
    const transfer = await client.sendTransaction({ account: holder, to: relayer, value: parseEther('1') })
    assert.equal((await client.waitForTransactionReceipt({ hash: transfer })).status, 'success')
    assert.ok(await client.getBalance({ address: holder }) < weight)

    await page.getByLabel('Voter or token holder').fill(holder)
    await press('Prove ETH balance')
    await expect(page.getByRole('status').filter({ hasText: formatEther(weight) + ' ETH' })).toBeVisible(wait)
    assert.equal(await client.readContract({ address: nativeWeight, abi, functionName: 'balanceOfAt', args: [holder, close] }), weight)
    assert.equal(await client.getBlockNumber(), close + 3n)
    await press('Prove ETH balance')
    await expect(page.getByRole('button', { name: 'Tabulate direct vote' })).toBeEnabled(wait)
    assert.equal(await client.getBlockNumber(), close + 3n, 'reusing a proven balance must not consume another block')
    await press('Tabulate direct vote')
    await expect.poll(() => client.readContract({ address: proposal, abi, functionName: 'results', args: [2] }), wait).toBe(weight)
    assert.equal(await client.getBlockNumber(), close + 4n)
  })
