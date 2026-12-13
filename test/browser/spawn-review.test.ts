import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { decodeFunctionData, getAddress, parseAbi, toFunctionSelector, zeroHash, type Address, type Hex } from 'viem'
import { factory } from '../../app/actions-ui/contracts.ts'
import { dashboardFixture } from './fixture.ts'

const wait = { timeout: 16_000 }

test('inherited voting source changes invalidate a review but preserve the confirmed asset and voting windows', { timeout: 90_000 }, async t => {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t)
  const { Democracy: parent, MiniMeToken, NativeETHWeight, ERC20StorageWeightFactory } = deployment.addresses
  const [account] = await client.getAddresses()
  const abi = parseAbi([
    'function setToken(address)', 'function token() view returns (address)',
    'function getOrCreate(address,uint256,uint256) returns (address)',
    'function adapterFor(address,uint256,uint256) view returns (address)'
  ])
  async function mined(hash: Hex) {
    const receipt = await client.waitForTransactionReceipt({ hash })
    expect(receipt.status).toBe('success')
    return receipt
  }
  // Simulate the parent democracy's self-call on this isolated Anvil deployment.
  async function rotate(token: Address) {
    await client.setBalance({ address: parent, value: 10n ** 18n })
    await client.impersonateAccount({ address: parent })
    try {
      await mined(await client.writeContract({ address: parent, account: parent, abi, functionName: 'setToken', args: [token], gas: 500_000n }))
    } finally {
      await client.stopImpersonatingAccount({ address: parent })
    }
  }
  const artifact = JSON.parse(await readFile('out/TestToken.sol/TestToken.json', 'utf8'))
  const token = (await mined(await client.deployContract({ account, abi: artifact.abi, bytecode: artifact.bytecode.object }))).contractAddress!
  const adapterArgs = { address: ERC20StorageWeightFactory, abi, args: [token, 1n, 0n] } as const
  await mined(await client.writeContract({ ...adapterArgs, account, functionName: 'getOrCreate' }))
  const adapter = await client.readContract({ ...adapterArgs, functionName: 'adapterFor' })

  const context = await browser.newContext()
  await installWallet(context)
  const page = await context.newPage()
  page.setDefaultTimeout(wait.timeout)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const summary = page.locator('#spawn-step-3')
  const review = button('Review sub-democracy')
  const create = button('Create sub-democracy')
  const native = page.getByText(/Wallet ETH at each track/)
  await page.goto(url + '/#/democracy/' + parent + '/spawn')
  await button('Connect wallet').first().click()
  await page.getByLabel('Democracy name').fill('Community grants')
  await page.getByLabel('Start delay (blocks)').fill('0')
  await page.getByLabel('Voting period (blocks)').fill('8')
  const tabulation = page.getByLabel('Tabulation period (blocks)')
  await tabulation.fill('0')
  await review.click()
  await expect(summary).toContainText(MiniMeToken, wait)
  await expect(summary).toContainText('Tabulation 0 (the network applies a 1-block minimum)')
  await rotate(NativeETHWeight)
  await expect(native).toBeVisible(wait)
  await expect(summary).toBeHidden()
  await expect(create).toBeHidden()

  // Individual claims need enough time to prove the closing ETH or ERC-20 balance.
  await tabulation.fill('4')
  await review.click()
  await expect(summary).toContainText('Native ETH · ' + NativeETHWeight, wait)
  // Rotate while publishing, before the dashboard's next periodic refresh.
  const nonce = await client.getTransactionCount({ address: account })
  await page.route(deployment.publishUrl, async route => {
    await rotate(adapter)
    await route.continue()
  }, { times: 1 })
  await create.click()
  await expect(page.getByRole('alert').filter({ hasText: /parent democracy’s voting asset changed/ })).toBeVisible(wait)
  await expect(create).toBeHidden()
  expect(await client.getTransactionCount({ address: account })).toBe(nonce)
  await expect(native).toBeHidden(wait)

  // A change during simulation must also stop the wallet request.
  await review.click()
  await expect(summary).toContainText(getAddress(token), wait)
  let simulated = false
  await page.route(deployment.rpcUrl + '*', async route => {
    const body = route.request().method() === 'POST' && route.request().postDataJSON()
    if (!simulated && body.method === 'eth_call' && getAddress(body.params[0].to) === deployment.addresses.DemocracyFactory) {
      simulated = true
      await rotate(NativeETHWeight)
    }
    await route.continue()
  })
  await create.click()
  await expect.poll(() => simulated, wait).toBe(true)
  await expect(page.getByRole('alert').filter({ hasText: /parent democracy’s voting asset changed/ })).toBeVisible(wait)
  expect(await client.getTransactionCount({ address: account })).toBe(nonce)
  await expect(native).toBeVisible(wait)
  await rotate(adapter)
  await expect(native).toBeHidden(wait)
  await expect(page.getByLabel('Stake in base units')).toHaveAttribute('readonly', '', wait)
  // The review must keep the adapter information already read by the form.
  await page.route(deployment.rpcUrl + '*', async route => {
    const body = route.request().method() === 'POST' && route.request().postDataJSON()
    if (body.method === 'eth_call' && body.params[0].data === toFunctionSelector('asset()')) {
      return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: '0x' } })
    }
    await route.fallback()
  })
  await review.click()
  await expect(summary).toContainText(getAddress(token), wait)
  await expect(summary).toContainText('Approval 9 blocks · Veto 1 block')
  await expect(summary).toContainText('Tabulation 4')
  await create.click()
  const open = page.getByRole('link', { name: 'Open sub-democracy' })
  await expect(open).toBeVisible(wait)
  const child = getAddress((await open.getAttribute('href'))!.split('/').at(-1)!)
  expect(await client.readContract({ address: child, abi, functionName: 'token' })).toBe(adapter)
  const hash = await summary.locator('dd').filter({ hasText: /^0x[0-9a-f]{64}$/i }).innerText()
  const tx = await client.getTransaction({ hash: hash as Hex })
  const call = decodeFunctionData({ abi: factory, data: tx.input })
  expect(call.args[7]).toEqual([0n, 8n, 4n])

  await rotate(NativeETHWeight)
  await expect(native).toBeVisible(wait)
  await expect(summary).toContainText(adapter)
  await expect(summary).toContainText(getAddress(token))
  await expect(summary).not.toContainText('Native ETH')
  await expect(summary).toContainText('Approval 9 blocks · Veto 1 block')
  await open.click()
  await page.getByRole('link', { name: /Root topic/ }).click()
  const rules = page.locator('dl.rules')
  await expect(rules).toContainText('Approval9 blocks')
  await expect(rules).toContainText('Veto1 block')
  await expect(rules).toContainText('Tabulation4 blocks')
  await button('PT — Mudar para português').click()
  await expect(rules).toContainText('Aprovação9 blocos')
  await expect(rules).toContainText('Veto1 bloco')

  // This deployment starts indexing with the child. Its parent is outside the directory.
  const reader = await browser.newPage({ locale: 'en', viewport: { width: 320, height: 640 } })
  await reader.route('**/31337.json', route => route.fulfill({ json: {
    ...deployment, deploymentBlock: Number(tx.blockNumber), addresses: { ...deployment.addresses, Democracy: child },
  } }))
  await reader.goto(url + '/#/democracy/' + child)
  const origin = reader.locator('.community-intro')
  await expect(origin.getByText('Parent democracy', { exact: true })).toBeVisible(wait)
  await expect(origin.getByText(parent, { exact: true })).toBeVisible()
  await expect(origin.getByText(zeroHash, { exact: true })).toBeVisible()
  await expect(origin.getByRole('link', { name: 'Root democracy' })).toHaveCount(0)
  expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
