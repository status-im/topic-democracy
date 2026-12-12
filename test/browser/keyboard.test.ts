import test from 'node:test'
import { expect } from '@playwright/test'
import { encodeFunctionData, parseAbi, zeroAddress, zeroHash } from 'viem'
import { createManifestStore } from '../../storage/manifest.ts'
import { dashboardFixture } from './fixture.ts'

const wait = { timeout: 15_000 }

test('keyboard focus follows pagination, wallet dialogs, delegated choices and launch feedback', { timeout: 90_000 }, async t => {
  const { browser, url, client, deployment, installWallet } = await dashboardFixture(t)
  const { Democracy: democracy, TestStatusNetwork: destination } = deployment.addresses
  const [account, recipient] = await client.getAddresses()
  const abi = parseAbi(['function mint(uint256)', 'function generateTokens(address,uint256)', 'function newProposalWithManifest(bytes32,address,bytes,uint256,bytes32)'])
  const store = createManifestStore(deployment)
  const mint = await client.writeContract({ address: destination, abi, functionName: 'mint', args: [1000n], account, gas: 300_000n })
  expect((await client.waitForTransactionReceipt({ hash: mint })).status).toBe('success')
  const start = await client.getBlockNumber() + 40n
  for (let i = 1n; i <= 11n; i++) {
    const data = encodeFunctionData({ abi, functionName: 'generateTokens', args: [recipient, i] })
    const { digest } = await store.publish({ version: 1, kind: 'proposal', chainId: deployment.chainId,
      title: 'Bolsa ' + i, description: '', context: { democracy }, action: { topic: zeroHash, destination, data } })
    const hash = await client.writeContract({ address: democracy, abi, functionName: 'newProposalWithManifest',
      args: [zeroHash, destination, data, start, digest], account })
    expect((await client.waitForTransactionReceipt({ hash })).status, 'Proposal ' + i).toBe('success')
  }
  const context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 320, height: 568 } })
  await installWallet(context)
  const page = await context.newPage()
  page.setDefaultTimeout(wait.timeout)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url + '/#/proposals')
  await expect(page).toHaveTitle('Propostas · GOV.BLOCK', wait)
  const quick = page.getByRole('navigation', { name: 'Acesso rápido' })
  await quick.getByRole('link', { name: 'Tópicos' }).press('Enter')
  await expect(page).toHaveTitle('Tópicos · GOV.BLOCK', wait)
  await quick.getByRole('link', { name: 'Propostas' }).press('Enter')
  await expect(page).toHaveTitle('Propostas · GOV.BLOCK', wait)
  await expect(page.getByRole('main')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('main').getByRole('link', { name: 'Visão geral' })).toBeFocused()
  const search = page.getByRole('searchbox')
  await search.fill('teste')
  await page.keyboard.press('Tab')
  await expect(button('Limpar busca')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(search).toBeFocused()
  await page.keyboard.type('abc')
  await expect(search).toHaveValue('abc')
  await button('Limpar filtros').press('Enter')
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
  for (const [label, range] of [['Próxima', '11–11'], ['Anterior', '1–10']]) {
    await button(label).press('Enter')
    const status = page.getByRole('status').filter({ hasText: range + ' de 11 resultados' })
    await expect(status).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.locator('main .ledger-row').first()).toBeFocused()
  }

  await button('Conectar carteira').first().click()
  const menu = button('Abrir menu')
  for (const close of ['Escape', 'Fechar', 'Desconectar carteira']) {
    await menu.press('Enter')
    await page.locator('.drawer .wallet.connected').press('Enter')
    await expect(page.locator('.wallet-dialog')).toBeVisible()
    if (close === 'Escape') await page.keyboard.press(close)
    else await button(close).press('Enter')
    await expect(menu).toBeFocused()
  }

  await button('Conectar carteira').first().click()
  await expect(page.locator('.top-controls .connected')).toBeVisible(wait)
  await page.goto(url + '/#/democracy/' + democracy + '/delegate')
  await button('Personalizado').click()
  const contract = page.getByLabel('Endereço do contrato', { exact: true })
  const confirm = button('Confirmar e assinar alteração')
  await page.getByRole('radio', { name: /Herdar do pai/ }).check()
  for (const bad of ['0xabc', zeroAddress]) {
    await contract.fill(bad)
    await expect(contract).toHaveAttribute('aria-invalid', 'true')
    await expect(contract).toHaveAccessibleDescription('Informe um endereço válido diferente de zero.')
    await expect(confirm).toBeDisabled()
  }
  await contract.fill(democracy)
  await expect(contract).toHaveAttribute('aria-invalid', 'false')
  await expect(confirm).toBeEnabled()
  const create = button('Criar delegação independente')
  await create.press('Enter')
  const back = button('Voltar às escolhas')
  await expect(back).toBeFocused()
  await expect(back).toBeInViewport()
  await back.press('Enter')
  await expect(create).toBeFocused()

  await page.goto(url + '/#/democracy/' + democracy + '/spawn')
  await page.getByLabel('Nome da democracia').fill('Conselho de cultura')
  const voting = page.getByLabel('Período de votação (blocos)')
  await voting.fill('0')
  const review = page.getByRole('button', { name: /Revisar e criar/ })
  await review.press('Enter')
  const alert = page.getByRole('alert').filter({ hasText: /pelo menos 1 para o período de votação/ })
  await expect(alert).toBeFocused(wait)
  await expect(alert).toBeInViewport()
  await voting.fill('8')
  for (const period of ['0', '1']) {
    await page.getByLabel('Período de apuração (blocos)').fill(period)
    await review.press('Enter')
    const summary = page.locator('#spawn-step-3')
    await expect(summary).toBeFocused(wait)
    await expect(summary).toContainText(period === '0' ? 'Apuração 0 (a rede aplica o mínimo de 1 bloco)' : 'Apuração 1')
  }
  await page.getByRole('combobox', { name: 'Ativo de voto', exact: true }).selectOption('erc20')
  await page.getByLabel('Endereço do token ERC-20').fill(destination)
  await page.getByLabel('Posição do mapeamento de saldos').fill('abc')
  await button('Localizar ou implantar adaptador ERC-20').press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Informe um número inteiro de pelo menos 0 para a posição do mapeamento de saldos.')
  await button('EN — Switch to English').press('Enter')
  await expect(button('PT — Mudar para português')).toBeVisible()
  await button('Find or deploy ERC-20 adapter').press('Enter')
  await expect(page.getByRole('alert')).toHaveText('Enter a whole number of at least 0 for balances mapping slot.')
})
