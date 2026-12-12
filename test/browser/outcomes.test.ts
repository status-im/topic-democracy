import assert from 'node:assert/strict'
import test from 'node:test'
import { expect } from '@playwright/test'
import { encodeFunctionData, getAddress, parseAbi, parseEther, parseEventLogs, zeroHash, type Hash } from 'viem'
import { delegation, track } from '../../app/actions-ui/contracts.ts'
import { createManifestStore } from '../../storage/manifest.ts'
import { dashboardFixture } from './fixture.ts'

const abi = parseAbi([
  'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
  'event ProposalCreated(address indexed approval,address indexed veto,bytes32 indexed topic,bytes32 manifestHash)',
  'function executeProposal(address) returns (bool,bytes)',
  'function voteDirect(uint8)', 'function tabulateDirect(address)', 'function finalize()',
  'function voteBlockEnd() view returns (uint256)', 'function tabulationBlockEnd() view returns (uint256)',
  'function generateTokens(address,uint256)', 'function mint(uint256)', 'function setOpen(bool)',
  'function balanceOf(address) view returns (uint256)'
])

test('voting blank stops a delegate on approval and leaves the same delegate in place for veto', { timeout: 90_000 }, async t => {
  const { url, browser, client, deployment, installWallet } = await dashboardFixture(t)
  const [holder, delegate] = await client.getAddresses()
  const { Democracy: democracy, TestStatusNetwork: status } = deployment.addresses
  async function mined(tx: Promise<Hash>) {
    const receipt = await client.waitForTransactionReceipt({ hash: await tx })
    assert.equal(receipt.status, 'success')
    return receipt
  }
  await mined(client.writeContract({ address: status, abi, functionName: 'mint', args: [parseEther('10')], account: holder }))
  const data = encodeFunctionData({ abi, functionName: 'generateTokens', args: [delegate, 42n] })
  const { digest } = await createManifestStore(deployment).publish({ version: 1, kind: 'proposal', chainId: deployment.chainId,
    title: 'Delegated grant', description: 'Grant 42 base units', context: { democracy }, action: { topic: zeroHash, destination: status, data } })
  const start = await client.getBlockNumber() + 6n
  const receipt = await mined(client.writeContract({ address: democracy, abi, functionName: 'newProposalWithManifest',
    args: [zeroHash, status, data, start, digest], account: holder }))
  const { approval, veto } = parseEventLogs({ abi, eventName: 'ProposalCreated', logs: receipt.logs })[0].args
  for (const address of [approval, veto]) {
    const source = await client.readContract({ address, abi: track, functionName: 'delegation' })
    await mined(client.writeContract({ address: source, abi: delegation, functionName: 'delegate', args: [delegate], account: holder }))
  }
  await client.mine({ blocks: Number(start - await client.getBlockNumber()) })
  await mined(client.writeContract({ address: approval, abi, functionName: 'voteDirect', args: [2], account: delegate }))
  const wallet = await browser.newContext()
  await installWallet(wallet)
  const page = await wallet.newPage()
  const wait = { timeout: 15_000 }
  page.setDefaultTimeout(wait.timeout)
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const panel = (name: string) => page.locator('article').filter({ has: page.getByRole('heading', { name, exact: true }) })
  await page.goto(url + '/#/democracy/' + democracy + '/proposal/' + approval)
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click()
  await press('Vote blank')
  await expect(page.getByText(/Tabulate direct vote.*after voting closes/)).toBeVisible(wait)
  await expect(panel('Approval').getByText('Blank', { exact: true })).toBeVisible(wait)
  const close = (address: typeof approval) => client.readContract({ address, abi, functionName: 'voteBlockEnd' })
  await client.mine({ blocks: Number(await close(approval) - await client.getBlockNumber()) })
  await mined(client.writeContract({ address: veto, abi, functionName: 'voteDirect', args: [2], account: delegate }))
  await client.mine({ blocks: Number(await close(veto) + 1n - await client.getBlockNumber()) })
  await press('Tabulate direct vote')
  await expect(panel('Approval').locator('dt', { hasText: 'Blank weight' }).locator('+ dd')).toHaveText('10 TST', wait)
  await expect(panel('Veto').locator('dt', { hasText: 'Your effective voter' }).locator('+ dd')).toHaveText(getAddress(delegate), wait)
  await page.getByLabel('Ballot track').selectOption('veto')
  await press('Tabulate delegated weight')
  await expect(panel('Veto').getByText('10 TST / 0 TST')).toBeVisible(wait)
  await expect(panel('Approval').getByText('0 TST / 0 TST')).toBeVisible(wait)
})

test('dashboard distinguishes rejection and veto, and retries an approved action after a revert', { timeout: 150_000 }, async t => {
  const { url, browser, client, manifest: { addresses }, deployment, installWallet } = await dashboardFixture(t)
  const store = createManifestStore(deployment)
  const [account, recipient] = await client.getAddresses()
  const democracy = addresses.Democracy
  const status = addresses.TestStatusNetwork
  const write = (hash: Promise<Hash>) => hash.then(hash => client.waitForTransactionReceipt({ hash }))
  async function mined(hash: Promise<Hash>) {
    const receipt = await write(hash)
    assert.equal(receipt.status, 'success')
    return receipt
  }
  async function advance(target: bigint) {
    const head = await client.getBlockNumber()
    if (head < target) await client.mine({ blocks: Number(target - head) })
  }
  await mined(client.writeContract({ address: status, abi, functionName: 'mint', args: [100n], account, gas: 300_000n }))
  const start = await client.getBlockNumber() + 12n
  const data = encodeFunctionData({ abi, functionName: 'generateTokens', args: [recipient, 42n] })
  const pairs = []
  for (const title of ['Rejected grant', 'Vetoed grant', 'Approved grant']) {
    const { digest } = await store.publish({ version: 1, kind: 'proposal', chainId: 31337, title,
      description: 'Grant 42 base units', context: { democracy }, action: { topic: zeroHash, destination: status, data } })
    const receipt = await mined(client.writeContract({ address: democracy, abi, functionName: 'newProposalWithManifest',
      args: [zeroHash, status, data, start, digest], account }))
    pairs.push(parseEventLogs({ abi, eventName: 'ProposalCreated', logs: receipt.logs })[0].args)
  }
  await advance(start)
  for (const [index, pair] of pairs.entries())
    await mined(client.writeContract({ address: pair.approval, abi, functionName: 'voteDirect', args: [index === 0 ? 1 : 2], account }))
  const blocked = pairs[1]
  await advance(await client.readContract({ address: blocked.approval, abi, functionName: 'voteBlockEnd' }))
  await mined(client.writeContract({ address: blocked.veto, abi, functionName: 'voteDirect', args: [2], account }))
  await advance(await client.readContract({ address: blocked.veto, abi, functionName: 'voteBlockEnd' }) + 1n)
  for (const address of [...pairs.map(p => p.approval), blocked.veto])
    await mined(client.writeContract({ address, abi, functionName: 'tabulateDirect', args: [account], account }))
  await advance(await client.readContract({ address: blocked.veto, abi, functionName: 'tabulationBlockEnd' }) + 1n)
  for (const pair of pairs) {
    for (const address of [pair.approval, pair.veto])
      await mined(client.writeContract({ address, abi, functionName: 'finalize', account }))
  }

  const context = await browser.newContext()
  await installWallet(context)
  const page = await context.newPage()
  const settle = page.getByRole('button', { name: 'Settle proposal', exact: true })
  const actionStatus = page.locator('.section-title').filter({ has: page.getByRole('heading', { name: 'Proposed action', exact: true }) }).locator('.pill')
  for (const [i, pair] of pairs.entries()) {
    await page.goto(url + '/#/democracy/' + democracy + '/proposal/' + pair.approval)
    // A full navigation can reload the shell. Connect after the proposal has been verified.
    await expect(page.getByRole('heading', { name: ['Rejected grant','Vetoed grant','Approved grant'][i] })).toBeVisible({ timeout: 12_000 })
    const connect = page.getByRole('button', { name: 'Connect wallet', exact: true }).first()
    if (await connect.isVisible()) await connect.click()
    if (i === 2) {
      await mined(client.writeContract({ address: status, abi, functionName: 'setOpen', args: [false], account }))
      const reverted = await write(client.writeContract({ address: democracy, abi, functionName: 'executeProposal',
        args: [pair.approval], account, gas: 600_000n }))
      assert.equal(reverted.status, 'reverted')
      await settle.click()
      await expect(page.getByRole('alert')).toContainText(/revert|disabled/i)
      await expect(actionStatus).toHaveText('Open')
      await mined(client.writeContract({ address: status, abi, functionName: 'setOpen', args: [true], account }))
    }
    await expect(settle).toBeEnabled({ timeout: 12_000 }).catch(async e => {
      t.diagnostic((await page.locator('body').innerText()).slice(-2200))
      throw e
    })
    await settle.click()
    await expect(actionStatus).toHaveText(['Rejected','Vetoed','Executed'][i], { timeout: 12_000 })
    assert.equal(await client.readContract({ address: addresses.MiniMeToken, abi, functionName: 'balanceOf', args: [recipient] }), i === 2 ? 42n : 0n)
  }
})
