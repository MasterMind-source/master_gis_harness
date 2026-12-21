/** One serial command owner for instance settings, host processes and the shared budget. */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { record, Refusal, units } from './common.ts'
import { credentials } from './credentials.ts'
import { doctor } from './doctor.ts'
import { instanceId, instances, modeOf } from './instances.ts'
import { Ledger, type Rate } from './ledger.ts'
import { compose, packOptions } from './packs.ts'
import type { Domain } from './release.ts'
import { listen } from './proxy.ts'
import { supervise } from './supervisor.ts'

export { installRelease, verifyRelease } from './release.ts'

function location(value: unknown) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Refusal('CHECK_RELEASE_PATHS')
  return value
}

function policy(root: string) {
  const path = join(root, 'policy.json')
  const input = existsSync(path) ? record(JSON.parse(readFileSync(path, 'utf8'))) : {}
  const rates: Record<string, Rate> = Object.create(null) as Record<string, Rate>
  for (const [model, value] of Object.entries(record(input.rates ?? {}))) {
    if (!/^[a-z0-9.-]{1,80}$/u.test(model)) throw new Refusal('INVALID_MODEL')
    const row = record(value)
    const rate = { context: units(row.context, 1), input: units(row.input, 1), output: units(row.output, 1) }
    units(rate.context * Math.max(rate.input, rate.output))
    rates[model] = rate
  }
  return {
    rates, concurrency: units(input.concurrency ?? 4, 1),
    cap: input.budgetCap == null ? null : units(input.budgetCap),
    minBytes: units(input.minBytes ?? 2 ** 30),
    configured: ['directory', 'checkout', 'publicKey', 'trustDomain'].some(key => key in input),
    release: () => {
      if ('checkout' in input || 'publicKey' in input || 'trustDomain' in input) throw new Refusal('CHECK_RELEASE_PATHS')
      return { directory: location(input.directory) }
    },
  }
}

/** Serve serialized local IPC. Call close on signals, EOF and application exit.
 * @param root - Trusted private data root, outside every workspace.
 * @param memory - Headless Linux opt-in to the file named by `GIS_LAUNCHER_ENV_FILE`.
 * @returns Command handler, host-only Messages transport for running instances and shutdown method.
 */
export function launcher(root: string, memory = false): ReturnType<typeof serve> {
  return serve(root, memory, 'release')
}

/** Test-only IPC entry. Never selected by policy, command payloads or environment.
 * @param root - Private test instance storage.
 * @param memory - Explicit Linux memory credential opt-in.
 * @returns Launcher bound exclusively to the public fixture build.
 */
export function testLauncher(root: string, memory = false): ReturnType<typeof serve> {
  return serve(root, memory, 'dev-test')
}

async function serve(root: string, memory: boolean, domain: Domain): Promise<{
  dispatch: (input: unknown) => Promise<unknown>
  messages: (id: string, requestId: string, body: string, signal: AbortSignal) => Promise<Response>
  exited: (id: string) => Promise<void> | undefined
  close: () => Promise<void>
}> {
  if (memory && process.platform !== 'linux') throw new Refusal('MEMORY_REQUIRES_LINUX')
  const credential = credentials(memory)
  const store = instances(root)
  const config = policy(root)
  const ledger = new Ledger(join(root, 'host'), config.cap)
  const proxy = await listen(ledger, { ...config, credential }).catch((error: unknown) => {
    ledger.close()
    throw error
  })
  const running = new Map<string, ReturnType<typeof supervise> & { token: string }>()
  const failed = new Set<string>()
  const stopping = new Set<string>()
  async function stop(id: string) {
    const host = running.get(id)
    if (!host) throw new Refusal('NOT_RUNNING')
    stopping.add(id)
    try { await host.stop() }
    catch {
      failed.add(id)
      throw new Refusal('CHECK_CLEANUP_LOG')
    } finally {
      running.delete(id)
      stopping.delete(id)
    }
    return id
  }
  async function dispatch(input: unknown) {
    const msg = record(input)
    switch (msg.action) {
      case 'gis-doctor': return doctor(modeOf(msg.mode), root, config.minBytes)
      case 'list': return { selected: store.selected(), instances: store.list(), running: [...running.keys()],
        cleanupFailed: [...failed], usage: ledger.summary(), packOptions: config.configured ? packOptions(config.release(), domain) : [] }
      case 'usage': return ledger.summary()
    }
    const id = instanceId(msg.id ?? store.selected())
    if (msg.action === 'stop') return stop(id)
    if (msg.action === 'select') return store.select(id)
    if (running.has(id) || failed.has(id)) throw new Refusal('INSTANCE_BUSY')
    switch (msg.action) {
      case 'create': return store.create(id, msg)
      case 'update': return store.update(id, msg)
      case 'delete':
        if (msg.id !== id) throw new Refusal('EXPLICIT_ID_REQUIRED')
        return store.delete(id)
      case 'verify':
      case 'start': {
        const settings = store.get(id)
        const release = config.release()
        const authorize = msg.authorizeGeoaiDev === true
        if (msg.action === 'verify') return compose(release, settings.packs, authorize, domain)
        if (!Object.keys(config.rates).length) throw new Refusal('CONFIGURE_TARIFF')
        if (settings.mode === 'native' && process.platform !== 'linux') throw new Refusal('USE_OCI')
        const session = proxy.issue(id)
        try {
          const host = supervise({
            dir: store.path(id), release, authorize, domain, config: settings,
            url: proxy.url, session, graceMs: 5000, readyMs: 60_000,
          })
          const live = { ...host, token: session.token }
          running.set(id, live)
          const ready = await host.ready
          void host.exit.then(async () => {
            if (running.get(id) !== live || stopping.has(id)) return
            try { await stop(id) }
            catch { process.stderr.write('DSH cleanup failed. Check the instance log.\n') }
          })
          return { id, ...ready }
        } catch (error) {
          await session.revoke()
          if (running.has(id)) await stop(id)
          throw error
        }
      }
      default: throw new Refusal('UNKNOWN_ACTION')
    }
  }
  return {
    dispatch,
    async messages(id, requestId, body, signal) {
      const host = running.get(id)
      if (!host || stopping.has(id)) throw new Refusal('NOT_RUNNING')
      await host.ready
      return fetch(proxy.url + '/v1/messages', {
        method: 'POST', redirect: 'error', signal, body,
        headers: { authorization: 'Bearer ' + host.token, 'x-deepseek-harness-request-id': requestId },
      })
    },
    exited: (id: string) => running.get(id)?.exit,
    async close() {
      const stops = await Promise.allSettled([...running.keys()].map(stop))
      try { await proxy.close() }
      finally { ledger.close() }
      if (failed.size || stops.some(item => item.status === 'rejected')) throw new Refusal('CHECK_CLEANUP_LOG')
    },
  }
}
