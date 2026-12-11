import assert from 'node:assert/strict'
import test from 'node:test'
import { expect } from '@playwright/test'
import { encodeFunctionData, parseAbi, parseEventLogs, zeroHash, type Hash } from 'viem'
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
