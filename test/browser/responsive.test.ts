import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { expect, type Page } from '@playwright/test'
import { encodeFunctionData, getAddress, parseAbi, toFunctionSelector, zeroHash } from 'viem'
import { createManifestStore } from '../../storage/manifest.ts'
import { dashboardFixture, holdWalletResponse } from './fixture.ts'

const abi = parseAbi([
  'function mint(uint256)', 'function generateTokens(address,uint256)',
  'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)',
])
const wait = { timeout: 12_000 }

async function checkLayout(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' overflows')
  if (process.env.UI_SCREENSHOTS) await page.screenshot({ path: join(process.env.UI_SCREENSHOTS, name + '.png'), fullPage: true })
}

test('Portuguese navigation, read-only search and connected voting at desktop and mobile widths', { timeout: 90_000 }, async t => {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t)
  const { Democracy: democracy, TestStatusNetwork: destination } = deployment.addresses
  const [account, recipient] = await client.getAddresses()
  const mint = await client.writeContract({ address: destination, abi, functionName: 'mint', args: [100n], account, gas: 300_000n })
  await client.waitForTransactionReceipt({ hash: mint })
  const store = createManifestStore(deployment)
  const data = encodeFunctionData({ abi, functionName: 'generateTokens', args: [recipient, 42n] })
  const start = await client.getBlockNumber() + 12n
  const title = 'Financiar 20 bolsas de estudo'
  for (const name of ['Atualizar o orçamento da biblioteca', 'Apoiar a educação digital', title]) {
    const { digest } = await store.publish({
      version: 1, kind: 'proposal', chainId: 31337, title: name, description: 'Destinar recursos ao programa de bolsas.',
      context: { democracy }, action: { topic: zeroHash, destination, data },
    })
    const hash = await client.writeContract({ address: democracy, abi, functionName: 'newProposalWithManifest',
      args: [zeroHash, destination, data, name === title ? start : start + 100n, digest], account })
    assert.equal((await client.waitForTransactionReceipt({ hash })).status, 'success')
  }
  await client.mine({ blocks: Number(start - await client.getBlockNumber()) })
  const reader = await browser.newPage({ locale: 'pt-BR', viewport: { width: 390, height: 844 } })
  // Recover incomplete schedules even when the local chain has stopped mining.
  let interruptDates = true
  const startSelector = toFunctionSelector('blockStart()')
  await reader.route(deployment.rpcUrl + '*', async route => {
    if (interruptDates && route.request().method() === 'POST') {
      const { method, params, id } = route.request().postDataJSON()
      if (method === 'eth_call' && params[0].data === startSelector) {
        await route.fulfill({ json: { jsonrpc: '2.0', id, result: '0x' } })
        return
      }
    }
    await route.continue()
  })
  await reader.route('**/networks.json', route => route.fulfill({ status: 503, body: '' }), { times: 1 })
  await reader.goto(url + '/#/proposals')
  await expect(reader.getByRole('heading', { name: 'Falha de conexão com a rede' })).toBeVisible(wait)
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Propostas')
  await reader.getByRole('navigation', { name: 'Acesso rápido' }).getByRole('link', { name: 'Visão geral' }).click()
  await expect(reader.getByRole('heading', { level: 1 })).toHaveText('Visão geral')
  await reader.getByRole('button', { name: 'Tentar novamente' }).click()
  await expect(reader.getByText(title, { exact: true })).toBeVisible(wait)
  await expect(reader.getByText('Aberta', { exact: true })).toHaveCount(3, wait)
  interruptDates = false
  await expect(reader.getByText('Agendada', { exact: true })).toHaveCount(2, wait)
  assert.equal(await client.getBlockNumber(), start)
  await reader.getByRole('button', { name: 'Conectar carteira' }).first().click()
  await expect(reader.getByRole('dialog')).toContainText('Nenhuma carteira detectada')
  await reader.keyboard.press('Escape')
  await reader.close()

  const context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1344, height: 756 } })
  await installWallet(context)
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  await page.goto(url)
  await expect(page.getByRole('heading', { name: 'Visão geral' })).toBeVisible(wait)
  await expect(page.getByText(title, { exact: true })).toBeVisible(wait)
  await expect(page.getByText(/modo de leitura/)).toBeVisible()
  await expect(page.getByText(/A aprovação autoriza a ação proposta/)).toBeVisible()
  await checkLayout(page, 'overview')
  await page.setViewportSize({ width: 390, height: 844 })
  await checkLayout(page, 'mobile')
  const menu = page.getByRole('button', { name: 'Abrir menu' })
  await expect(menu).toHaveAttribute('aria-expanded', 'false')
  await menu.click()
  await expect(page.locator('.mobile-tools button[aria-haspopup="dialog"]')).toHaveAttribute('aria-expanded', 'true')
  await checkLayout(page, 'drawer')
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')
  await menu.click()
  await page.getByRole('dialog').getByRole('link', { name: 'Propostas' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const quick = page.getByRole('navigation', { name: 'Acesso rápido' })
  await quick.getByRole('link', { name: 'Tópicos' }).click()
  await page.getByRole('button', { name: 'Com propostas abertas' }).click()
  await expect(page.getByText('Tópico raiz', { exact: true })).toBeVisible()
  await quick.getByRole('link', { name: 'Propostas' }).click()
  const search = page.getByRole('searchbox')
  for (const term of ['democracia raiz', 'topico raiz', zeroHash]) {
    await search.fill(term)
    await expect(page.locator('.proposal-list a')).toHaveCount(3)
  }
  await search.fill('educacao')
  await expect(page.getByText('Apoiar a educação digital')).toBeVisible(wait)
  await expect(page.getByText(title)).toHaveCount(0)
  await search.fill('nenhuma proposta')
  await checkLayout(page, 'empty')
  await page.getByRole('button', { name: 'Limpar filtros' }).click()
  await page.getByRole('button', { name: 'Em andamento' }).click()
  await expect(page.locator('.proposal-list a')).toHaveCount(1)
  await page.getByText(title).click()
  await page.getByRole('button', { name: 'Conectar carteira' }).first().click()
  await expect(page.locator('.top-controls .connected')).toBeVisible(wait)
  const veto = page.getByRole('button', { name: 'Selecionar Veto' })
  await veto.click()
  await expect(veto).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Selecionar Aprovação' }).click()
  await checkLayout(page, 'vote-mobile')
  await page.setViewportSize({ width: 1344, height: 756 })
  await checkLayout(page, 'vote')

  // A wallet can still expose the address after a local disconnect. Hold
  // estimation until the user disconnects and verify that the vote never sends.
  let estimating = false
  let interruptResult = false
  const resultSelector = toFunctionSelector('result()')
  let release!: () => void
  const resume = new Promise<void>(resolve => { release = resolve })
  const nonce = await client.getTransactionCount({ address: account })
  await page.route(deployment.rpcUrl + '*', async route => {
    if (interruptResult && route.request().method() === 'POST') {
      const { method, params, id } = route.request().postDataJSON()
      if (method === 'eth_call' && params[0].data === resultSelector) {
        await route.fulfill({ json: { jsonrpc: '2.0', id, result: '0x' } })
        return
      }
    }
    if (route.request().method() === 'POST' && route.request().postDataJSON().method === 'eth_estimateGas') {
      estimating = true
      await resume
    }
    await route.continue()
  })
  await page.getByRole('button', { name: 'Votar a favor', exact: true }).click()
  try {
    await expect.poll(() => estimating, wait).toBe(true)
    await expect(veto).toBeDisabled()
    await expect(page.getByLabel('Etapa da votação')).toBeDisabled()
    // A failed background read must not unlock a second vote during confirmation.
    const approve = page.getByRole('button', { name: 'Votar a favor', exact: true })
    interruptResult = true
    await client.mine({ blocks: 1 })
    await expect(approve).toBeHidden(wait)
    interruptResult = false
    await client.mine({ blocks: 1 })
    await expect(approve).toBeVisible(wait)
    await expect(approve).toBeDisabled()
    await page.locator('.top-controls .connected').click()
    await page.getByRole('button', { name: 'Desconectar carteira' }).click()
  } finally {
    release()
  }
  await expect(page.getByRole('alert')).toContainText('A conta ou a rede mudou', wait)
  assert.equal(await client.getTransactionCount({ address: account }), nonce)
  await page.unroute(deployment.rpcUrl + '*')
  await page.getByRole('button', { name: 'Conectar carteira' }).first().click()
  await expect(page.locator('.top-controls .connected')).toBeVisible(wait)
  // viem checks the chain once more after the two application checks.
  const chainCheck = await holdWalletResponse(page, deployment.rpcUrl, 'eth_chainId', 3)
  await page.getByRole('button', { name: 'Votar a favor', exact: true }).click()
  try {
    await expect.poll(chainCheck.pending, wait).toBe(true)
    await page.locator('.top-controls .connected').click()
    await page.getByRole('button', { name: 'Desconectar carteira' }).click()
  } finally {
    chainCheck.release()
  }
  await expect(page.getByText('Processando…', { exact: true })).toHaveCount(0, wait)
  assert.equal(await client.getTransactionCount({ address: account }), nonce)
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByRole('button', { name: 'Conectar carteira' }).first().click()
  await expect(page.locator('.top-controls .connected')).toBeVisible(wait)
  // A late receipt belongs to the voter who sent the transaction.
  let waiting = false
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  await page.route(deployment.rpcUrl + '*', async route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON().method === 'eth_getTransactionReceipt') {
      waiting = true
      await gate
    }
    await route.fallback()
  })
  await page.getByRole('button', { name: 'Votar a favor', exact: true }).click()
  try {
    await expect.poll(() => waiting, wait).toBe(true)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fixture:select-account', { detail: 1 })))
    await expect(page.locator('.top-controls .connected')).toHaveAttribute('title', getAddress(recipient), wait)
  } finally {
    finish()
  }
  await expect(page.getByText('Processando…', { exact: true })).toHaveCount(0, wait)
  await expect(page.getByText('Voto a favor registrado.', { exact: true })).toHaveCount(0)
  await expect(veto).toBeEnabled()
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('fixture:select-account', { detail: 0 })))
  await expect(page.getByText('Voto a favor registrado.', { exact: true })).toBeVisible(wait)
  await page.getByRole('link', { name: 'Gerenciar delegação' }).click()
  await expect(page.locator('.delegation-editor')).toBeVisible(wait)
  await checkLayout(page, 'delegation')
  await expect(page.getByRole('button', { name: 'Confirmar e assinar alteração' })).toBeDisabled()
  await page.getByRole('link', { name: 'Democracias', exact: true }).click()
  await page.getByRole('link', { name: 'Criar subdemocracia' }).click()
  await expect(page.locator('.creation-flow')).toBeVisible(wait)
  await checkLayout(page, 'creation')
  await page.setViewportSize({ width: 320, height: 700 })
  await checkLayout(page, 'creation-small')
  await page.getByRole('button', { name: 'Switch to English' }).click()
  await expect(page.getByRole('heading', { name: 'Spawn sub-democracy', exact: true })).toBeVisible()
  await page.locator('.top-controls .connected').click()
  await page.getByRole('button', { name: 'Disconnect wallet' }).click()
  await expect(page.locator('.top-controls .connected')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  assert.deepEqual(errors, [])
})
