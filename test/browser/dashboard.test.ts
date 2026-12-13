import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { expect, type Page } from '@playwright/test'
import { encodeFunctionData, getAddress, parseAbi, toHex, zeroHash, type Address } from 'viem'
import { dashboardFixture, waitForContractRead } from './fixture.ts'
import { cidForDigest } from '../../storage/manifest.ts'

const token = parseAbi(['function mint(uint256)', 'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)'])
const governance = parseAbi([
  'function topicInfo(bytes32) view returns ((bytes32 parent,address approveDelegation,address vetoDelegation,address proposalFactory,uint256 stakeValue,uint8 quorum,uint256 startBlockDelay,uint256 votingBlockDelay,uint256 tabulationBlockDelay))',
  'function parentDelegation() view returns (address)',
  'function blockStart() view returns (uint256)', 'function voteBlockEnd() view returns (uint256)',
  'function tabulationBlockEnd() view returns (uint256)', 'function result() view returns (uint8)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)',
  'function signedRevealBlockEnd() view returns (uint256)',
  'function delegatedTo(address) view returns (address)', 'function delegatedToAt(address,uint256) view returns (address)',
  'function delegate(address)', 'function precomputeDelegation(address,bool)', 'function tabulateDelegated(address,bool)',
  'function tabulated(address) view returns (address)', 'function cachedDelegateOf(address) view returns (address)'
])
const wait = { timeout: 16_000 }

test('mixed-trust sub-democracy, independent discovery, portable approval ballot and execution', { timeout: 180_000 }, async t => {
  const { url, rpcUrl, browser, client, manifest: { addresses }, installWallet, temp } = await dashboardFixture(t)
  const [account, spender, holder] = await client.getAddresses()
  for (const owner of [account, holder]) {
    const mint = await client.writeContract({ address: addresses.TestStatusNetwork, abi: token, functionName: 'mint',
      args: [100n], account: owner, gas: 300_000n })
    assert.equal((await client.waitForTransactionReceipt({ hash: mint })).status, 'success')
  }
  async function advanceTo(target: bigint) {
    const head = await client.getBlockNumber()
    if (target > head) await client.mine({ blocks: Number(target - head) })
  }
  const ctx = await browser.newContext()
  await installWallet(ctx)
  const page = await ctx.newPage()
  page.setDefaultTimeout(12_000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  async function press(p: Page, label: string) {
    const button = p.getByRole('button', { name: label, exact: true })
    await expect(button).toBeEnabled(wait)
    await button.click()
  }
  async function scenario() {
    await page.goto(url + '/#/democracy/' + addresses.Democracy)
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click()
    await page.getByRole('link', { name: 'Manage delegation' }).first().click()
    await expect(page.getByText('Changes apply to every topic that uses this delegation contract.')).toBeVisible(wait)
    await expect(page.getByLabel('Delegation setting').locator('option[value="reset"]')).toHaveText('Clear my choice on this contract')
    await page.getByLabel('Delegation contract').selectOption('veto')
    await page.getByLabel('Delegate address').fill(spender)
    await press(page, 'Update delegation')
    await expect(page.getByRole('status').filter({ hasText: 'Delegation updated.' })).toBeVisible(wait)
    await page.getByRole('link', { name: 'Root democracy', exact: true }).click()
    await page.getByRole('link', { name: 'Spawn sub-democracy' }).first().click()
    await page.getByLabel('Democracy name').fill('Grants council')
    await page.getByLabel('Description', { exact: true }).fill('Funds community proposals.')
    const veto = page.getByRole('group', { name: 'Veto delegation', exact: true })
    await veto.getByLabel('Trust relationship').selectOption('specialize')
    await page.getByLabel('Voting period (blocks)').fill('12')
    await press(page, 'Review sub-democracy')
    await expect(page.getByRole('heading', { name: 'Launch review' })).toBeVisible()
    await press(page, 'Create sub-democracy')
    const openChild = page.getByRole('link', { name: 'Open sub-democracy' })
    await expect(openChild).toBeVisible(wait)
    const child = getAddress((await openChild.getAttribute('href'))!.split('/').at(-1)!)
    async function topic(address: Address) {
      return client.readContract({ address, abi: governance, functionName: 'topicInfo', args: [zeroHash] })
    }
    const [root, branch] = await Promise.all([topic(addresses.Democracy), topic(child)])
    assert.equal(branch.approveDelegation, root.approveDelegation)
    for (const [from, to] of [[holder, spender], [spender, account]]) {
      const hash = await client.writeContract({ address: branch.approveDelegation, abi: governance, functionName: 'delegate', args: [to], account: from })
      assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success')
    }
    assert.notEqual(branch.vetoDelegation, root.vetoDelegation)
    assert.equal(await client.readContract({ address: branch.vetoDelegation, abi: governance, functionName: 'parentDelegation' }), root.vetoDelegation)
    const reader = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const mobile = await reader.newPage()
    await mobile.goto(url + '/')
    await expect(mobile.getByText('Grants council', { exact: true }).first()).toBeVisible(wait)
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile dashboard overflows')
    await mobile.keyboard.press('Tab')
    assert.ok(await mobile.evaluate(() => document.activeElement && document.activeElement !== document.body), 'Keyboard focus is missing')
    if (process.env.DASHBOARD_SCREENSHOT) {
      await mobile.setViewportSize({ width: 1440, height: 900 })
      await mobile.getByRole('heading', { name: 'Governance overview' }).click()
      await mobile.screenshot({ path: process.env.DASHBOARD_SCREENSHOT })
    }
    await reader.close()

    await openChild.click()
    await page.getByRole('link', { name: 'Manage delegation' }).first().click()
    await page.getByLabel('Delegation contract').selectOption('veto')
    const readDelegate = () => client.readContract({ address: branch.vetoDelegation, abi: governance, functionName: 'delegatedTo', args: [account] })
    assert.equal((await readDelegate()).toLowerCase(), spender.toLowerCase())
    await page.getByLabel('Delegation setting').selectOption('self')
    await press(page, 'Update delegation')
    await expect.poll(async () => (await readDelegate()).toLowerCase(), wait).toBe(account.toLowerCase())
    const overriddenAt = await client.getBlockNumber()
    await page.getByLabel('Delegation setting').selectOption('reset')
    await press(page, 'Update delegation')
    await expect.poll(async () => (await readDelegate()).toLowerCase(), wait).toBe(spender.toLowerCase())
    await page.getByLabel('Snapshot block').fill(String(overriddenAt))
    await press(page, 'Trace delegation')
    await expect(page.getByText('Self-delegation ends this chain.')).toBeVisible(wait)
    const tracedCall = encodeFunctionData({ abi: governance, functionName: 'delegatedToAt', args: [account, overriddenAt] })
    let releaseTrace!: () => void
    let traceStarted!: () => void
    const traceGate = new Promise<void>(resolve => { releaseTrace = resolve })
    const traceRead = new Promise<void>(resolve => { traceStarted = resolve })
    let held = false
    await page.route(rpcUrl, async route => {
      const { method, params } = route.request().postDataJSON()
      if (!held && method === 'eth_call' && params[0].to.toLowerCase() === branch.vetoDelegation.toLowerCase() &&
          params[0].data === tracedCall) {
        held = true
        traceStarted()
        await traceGate
      }
      await route.continue()
    })
    await press(page, 'Trace delegation')
    await traceRead
    await expect(page.getByLabel('Delegation contract')).toBeDisabled()
    releaseTrace()
    await expect(page.getByText('Self-delegation ends this chain.')).toBeVisible(wait)
    await page.unroute(rpcUrl)
    let sawTraceRead = false
    await page.route(rpcUrl, async route => {
      const { method, params } = route.request().postDataJSON()
      const call = params[0]
      if (method === 'eth_call' && call.to.toLowerCase() === branch.vetoDelegation.toLowerCase() &&
          call.data === tracedCall) sawTraceRead = true
      if (method === 'eth_getBlockByNumber' && call === toHex(overriddenAt) && sawTraceRead) {
        const response = await route.fetch()
        const body = await response.json()
        body.result.hash = toHex(0xdeadn, { size: 32 })
        await route.fulfill({ response, body: JSON.stringify(body) })
      } else await route.continue()
    })
    await press(page, 'Trace delegation')
    await expect(page.getByRole('alert').filter({ hasText: 'The chain reorganized while tracing delegation.' })).toBeVisible(wait)
    await page.unroute(rpcUrl)
    await page.getByRole('link', { name: 'Grants council', exact: true }).click()
    await page.getByRole('link', { name: 'New proposal' }).first().click()
    await page.getByLabel('Proposal name').fill('Authorize grant')
    await page.getByLabel('Description', { exact: true }).fill('Allow the grants steward to distribute 42 token units.')
    await page.getByRole('combobox', { name: /^Action/ }).selectOption('advanced')
    await page.getByLabel('Destination contract').fill(addresses.MiniMeToken)
    const unfunded = encodeFunctionData({ abi: token, functionName: 'transfer', args: [spender, 1n] })
    assert.equal((await client.call({ account: child, to: addresses.MiniMeToken, data: unfunded })).data, zeroHash)
    await page.getByLabel('Calldata', { exact: true }).fill(unfunded)
    await press(page, 'Review proposal')
    await expect(page.getByRole('alert').filter({ hasText: /Token action failed/ })).toBeVisible(wait)
    await expect(page.getByText('Successful from the democracy address')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Submit proposal' })).toHaveCount(0)
    await page.getByLabel('Calldata', { exact: true }).fill(encodeFunctionData({ abi: token, functionName: 'approve', args: [spender, 42n] }))
    await press(page, 'Review proposal')
    await expect(page.getByText('0x095ea7b3', { exact: true })).toBeVisible(wait)
    await press(page, 'Submit proposal')
    const openProposal = page.getByRole('link', { name: 'Open proposal' })
    await expect(openProposal).toBeVisible(wait)
    await openProposal.click()
    const events = await client.getLogs({ address: child, event: governance[6], fromBlock: 0n, strict: true })
    assert.equal(events.length, 1)
    const { approval, veto: vetoTrack, manifestHash } = events[0].args
    const end = (address: Address, functionName: 'blockStart' | 'voteBlockEnd' | 'signedRevealBlockEnd' | 'tabulationBlockEnd') =>
      client.readContract({ address, abi: governance, functionName })
    await advanceTo(await end(approval, 'blockStart'))
    const corrupt = await browser.newContext()
    await installWallet(corrupt)
    await corrupt.route('**/ipfs/' + cidForDigest(manifestHash) + '?*', route =>
      route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' }))
    const guarded = await corrupt.newPage()
    await guarded.goto(page.url())
    await guarded.getByRole('button', { name: 'Connect wallet', exact: true }).first().click()
    await guarded.getByText('Manifest details', { exact: true }).click()
    await expect(guarded.getByText(/different manifest digest/)).toBeVisible(wait)
    await expect(guarded.getByText('Signing requires verified proposal metadata and matching on-chain calldata.')).toBeVisible(wait)
    await expect(guarded.getByRole('button', { name: 'Vote approve', exact: true })).toBeDisabled()
    await corrupt.close()
    await page.getByText('Portable signed ballots', { exact: true }).click()
    const signing = page.getByRole('button', { name: 'Sign ballot file' })
    await expect(signing).toBeEnabled(wait)
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15_000 }), signing.click()])
    const path = join(temp, 'approval.json')
    await download.saveAs(path)
    await press(page, 'Clear batch')
    await page.getByLabel('Import ballot files').setInputFiles(path)
    await press(page, 'Publish ballot root')
    await expect(page.getByRole('status').filter({ hasText: /Ballot root published at position 0/ })).toBeVisible(wait)
    const precompute = page.getByText('Precompute a long delegation chain', { exact: true })
    await expect(precompute).toHaveCount(0)
    const close = await end(approval, 'voteBlockEnd')
    await advanceTo(close + 1n)
    await press(page, 'Reveal selected ballot')
    await expect(page.getByRole('status').filter({ hasText: /reveal/i })).toBeVisible(wait)
    const [revealEnd, approvalEnd, vetoEnd] = await Promise.all([
      end(approval, 'signedRevealBlockEnd'), end(approval, 'tabulationBlockEnd'), end(vetoTrack, 'tabulationBlockEnd')
    ])
    assert.ok(approvalEnd > revealEnd)
    await advanceTo(revealEnd)
    await expect(page.getByRole('button', { name: 'Reveal selected ballot' })).toBeDisabled(wait)
    await expect(page.getByRole('button', { name: 'Tabulate delegated weight' })).toBeEnabled(wait)
    await expect(page.getByRole('button', { name: 'Finalize track' })).toBeDisabled()
    await page.getByLabel('Voter or token holder').fill(holder)
    await precompute.click()
    const start = page.getByLabel('Starting address')
    await start.fill('invalid')
    await press(page, 'Precompute delegation')
    await expect(page.getByRole('alert').filter({ hasText: 'Enter a valid starting address.' })).toBeVisible()
    await start.fill(spender)
    await press(page, 'Precompute delegation')
    await expect(page.getByRole('status').filter({ hasText: 'Delegation precomputed for ' + getAddress(spender) })).toBeVisible(wait)
    const latestInput = async () => (await client.getBlock({ includeTransactions: true })).transactions[0].input
    assert.equal(await latestInput(), encodeFunctionData({ abi: governance, functionName: 'precomputeDelegation', args: [spender, false] }))
    const panel = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Approval', exact: true }) })
    await expect(panel.getByText('Your effective voter')).toBeVisible(wait)
    await expect(panel.getByText(getAddress(account), { exact: true })).toBeVisible(wait)
    const cached = encodeFunctionData({ abi: governance, functionName: 'cachedDelegateOf', args: [holder] })
    await Promise.all([
      waitForContractRead(page, rpcUrl, approval, cached),
      press(page, 'Find effective voter')
    ])
    await expect(page.getByRole('status').filter({ hasText: `Effective voter at snapshot block ${close} is ${getAddress(account)}.` })).toBeVisible(wait)
    await press(page, 'Tabulate delegated weight')
    await expect(page.getByRole('status').filter({ hasText: 'Delegated weight tabulated.' })).toBeVisible(wait)
    assert.equal(await latestInput(), encodeFunctionData({ abi: governance, functionName: 'tabulateDelegated', args: [holder, true] }))
    assert.equal(await client.readContract({ address: approval, abi: governance, functionName: 'tabulated', args: [holder] }), getAddress(account))
    await advanceTo(approvalEnd)
    await press(page, 'Finalize track')
    await expect(precompute).toHaveCount(0)
    await expect.poll(() => client.readContract({ address: approval, abi: governance, functionName: 'result' }), wait).toBe(2)
    assert.equal(await client.getBlockNumber(), approvalEnd + 1n)
    await page.getByLabel('Ballot track').selectOption({ label: 'Veto' })
    await advanceTo(vetoEnd)
    await press(page, 'Finalize track')
    await expect.poll(() => client.readContract({ address: vetoTrack, abi: governance, functionName: 'result' }), wait).not.toBe(0)
    await press(page, 'Settle proposal')
    await expect.poll(() => client.readContract({ address: addresses.MiniMeToken, abi: token, functionName: 'allowance', args: [child, spender] }), wait).toBe(42n)
    await expect(page.getByText('Executed', { exact: true }).first()).toBeVisible(wait)
    assert.deepEqual(errors, [])
  }
  await scenario().catch(async error => {
    t.diagnostic(errors.join('\n'))
    t.diagnostic((await page.locator('body').innerText()).slice(-4500))
    throw error
  })
})
