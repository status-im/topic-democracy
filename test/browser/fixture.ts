import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { preview } from 'vite'
import { chromium, type BrowserContext, type Page, type Route } from '@playwright/test'
import { createTestClient, http, publicActions, walletActions } from 'viem'
import { foundry } from 'viem/chains'
import { deployLocal } from '../../scripts/deploy-local.ts'
import { createPublisher, publisherConfig } from '../../storage/server.ts'
import { startKubo } from '../storage/kubo.ts'

// Delay the test wallet's RPC without blocking the dashboard's polling requests.
export async function holdWalletResponse(page: Page, rpcUrl: string, method: string, occurrence = 1) {
  let pending = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  async function handle(route: Route) {
    const body = route.request().method() === 'POST' && route.request().postDataJSON()
    if (body.method !== method || !String(body.id).startsWith('wallet-') || --occurrence !== 0) {
      return route.fallback()
    }
    pending = true
    await gate
    await route.continue()
  }
  await page.route(rpcUrl + '*', handle)
  return { pending: () => pending, release }
}

export async function dashboardFixture(t: TestContext) {
  // Close Chromium and the preview server before deleting files they may still be serving.
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const temp = await mkdtemp(join(tmpdir(), 'topic-democracy-browser-'))
  cleanup.defer(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
  await cp('dist', join(temp, 'dist'), { recursive: true })
  const anvil = spawn('anvil', ['--port','0','--host','127.0.0.1','--chain-id','31337','--hardfork','cancun'],
    { stdio: ['ignore','pipe','pipe'], windowsHide: true })
  const stopped = new Promise<void>(resolve => anvil.once('close', () => resolve()))
  cleanup.defer(async () => { anvil.kill(); await stopped })
  const rpcUrl = await new Promise<string>((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('Timed out starting Anvil.')), 15_000)
    anvil.once('error', error => { clearTimeout(timer); reject(error) })
    anvil.once('close', () => { clearTimeout(timer); reject(new Error('Anvil exited during startup.')) })
    anvil.stdout.on('data', b => {
      out = (out + b.toString()).slice(-4096)
      const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1]
      if (port) { clearTimeout(timer); resolve('http://127.0.0.1:' + port) }
    })
  })
  const manifest = await deployLocal(rpcUrl, join(temp, '31337.json'))
  const client = createTestClient({ mode: 'anvil', chain: foundry, cacheTime: 0, transport: http(rpcUrl) })
    .extend(publicActions).extend(walletActions)
  const kubo = await startKubo(process.env.KUBO_BINARY || 'ipfs')
  cleanup.defer(() => kubo.close())
  const origins: string[] = []
  const publisher = createPublisher({ ...publisherConfig({}), kuboRpc: kubo.kuboRpc, origins })
  function origin(server: { address(): string | AddressInfo | null }) {
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  }
  publisher.listen(0, '127.0.0.1')
  await once(publisher, 'listening')
  cleanup.use(publisher)
  const deployment = { ...manifest, gateways: [kubo.gateway], publishUrl: origin(publisher) + '/manifests' }
  const frontend = await preview({ configFile: false, root: temp, logLevel: 'error', build: { outDir: 'dist' },
    preview: { host: '127.0.0.1', port: 0 }, plugins: [{
      name: 'isolated-deployment-manifest',
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          const body = req.url === '/31337.json' ? deployment : req.url === '/networks.json'
            ? [{ name: 'Local Anvil', manifest: './31337.json' }] : undefined
          if (!body) { next(); return }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
        })
      }
    }] })
  cleanup.defer(() => frontend.close())
  const url = origin(frontend.httpServer)
  origins.push(url)
  if (!(await fetch(url + '/')).ok) throw new Error('Build the production dashboard before running browser tests.')
  const browser = await chromium.launch()
  cleanup.defer(() => browser.close())

  async function installWallet(context: BrowserContext, accountIndex = 0) {
    // Only points at this fixture's ephemeral Anvil unlocked test account.
    await context.addInitScript(({ rpcUrl, accountIndex }) => {
      let sequence = 0
      const events = new EventTarget()
      window.addEventListener('fixture:select-account', event => {
        accountIndex = (event as CustomEvent<number>).detail
        events.dispatchEvent(new Event('accountsChanged'))
      })
      const provider = {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          const rpcMethod = method === 'eth_requestAccounts' ? 'eth_accounts' : method
          const response = await fetch(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'wallet-' + ++sequence, method: rpcMethod, params: params ?? [] }) })
          const result = await response.json()
          if (result.error) throw Object.assign(new Error(result.error.message), result.error)
          return rpcMethod === 'eth_accounts' ? result.result.slice(accountIndex, accountIndex + 1) : result.result
        },
        on: events.addEventListener.bind(events),
        removeListener: events.removeEventListener.bind(events),
      }
      window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider',
        { detail: { info: { uuid: 'c979d2a1-1587-409e-ad70-8c321069d381', name: 'Isolated Anvil', rdns: 'test.anvil' }, provider } })))
    }, { rpcUrl, accountIndex })
  }
  return { browser, url, rpcUrl, kubo, client, manifest, deployment, installWallet, temp }
}
