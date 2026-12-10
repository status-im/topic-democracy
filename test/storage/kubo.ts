import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** A disposable, isolated Kubo repository and daemon with OS-assigned loopback ports. */
export async function startKubo(binary: string) {
  const dir = await mkdtemp(join(tmpdir(), 'topic-democracy-ipfs-'))
  const env = { ...process.env, IPFS_PATH: dir }
  const options = { env, windowsHide: true, timeout: 30_000 }
  try {
    await run(binary, ['init', '--profile=test'], options)
    for (const kind of ['API', 'Gateway'])
      await run(binary, ['config', 'Addresses.' + kind, '/ip4/127.0.0.1/tcp/0'], options)
    const proc = spawn(binary, ['--offline', 'daemon'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const closed = new Promise<void>(resolve => proc.once('close', () => resolve()))
    let log = ''
    let kuboRpc = ''
    let gateway = ''
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Kubo startup timed out. ' + log)), 30_000)
        const settle = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve() }
        proc.once('error', error => settle(error))
        proc.once('exit', code => settle(new Error(`Kubo exited (${code}). ${log}`)))
        const append = (chunk: Buffer) => {
          log += chunk.toString()
          const apiPort = /RPC API server listening on \/ip4\/127\.0\.0\.1\/tcp\/(\d+)/i.exec(log)?.[1]
          const gatewayPort = /Gateway(?: server)? listening on \/ip4\/127\.0\.0\.1\/tcp\/(\d+)/i.exec(log)?.[1]
          if (apiPort && gatewayPort && log.includes('Daemon is ready')) {
            kuboRpc = 'http://127.0.0.1:' + apiPort
            gateway = 'http://127.0.0.1:' + gatewayPort
            settle()
          }
        }
        proc.stdout.on('data', append)
        proc.stderr.on('data', append)
      })
    } catch (error) {
      proc.kill()
      await closed
      throw error
    }
    return {
      kuboRpc, gateway,
      async close() {
        const timer = setTimeout(() => proc.kill(), 5000)
        try {
          await fetch(kuboRpc + '/api/v0/shutdown', { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => {})
          await closed
        } finally {
          clearTimeout(timer)
          await rm(dir, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}
