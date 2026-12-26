/// <reference lib="es2025.promise" />
/** One serial command owner for instance settings, host processes and the shared budget. */
import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { record, Refusal, units } from './common.ts'
import { credentials, credentialStatus, requireCredential } from './credentials.ts'
import { discoverReleases, type ReleaseLocations } from './discovery.ts'
import { doctor } from './doctor.ts'
import { doctorSelection, instanceId, instances, modeOf } from './instances.ts'
import { Ledger, reservation, type Rate } from './ledger.ts'
import { compose, packOptions } from './packs.ts'
import { inspectRelease, type Domain } from './release.ts'
import { listen, probeModel } from './proxy.ts'
import { supervise } from './supervisor.ts'

export { discoverReleases, type ReleaseLocations, type ReleaseCandidate } from './discovery.ts'
export type { Release } from './packs.ts'
export { offlinePricing, resolveModelRate, type PricingTable, type Rate } from './pricing.ts'
export { inspectRelease, installRelease, trustedPython, verifyRelease, type Domain } from './release.ts'

function hostLocations(root: string): ReleaseLocations {
  const { GIS_LAUNCHER_RELEASE_DIR: environment, GIS_LAUNCHER_RESOURCES: resources,
    GIS_LAUNCHER_SIBLING: sibling, GIS_LAUNCHER_SYSTEM_DATA: systemData } = process.env
  return {
    ...(environment !== undefined && { environment }),
    ...(resources !== undefined && { resources }),
    sibling: sibling ?? dirname(process.execPath),
    systemData: systemData ?? dirname(root),
  }
}

function location(value: unknown) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Refusal('CHECK_RELEASE_PATHS')
  return value
}

function readPolicy(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile()) throw new Refusal('INVALID_POLICY')
  return readFileSync(path, 'utf8')
}

function parsePolicy(source: string | undefined) {
  try { return record(JSON.parse(source ?? '{}')) }
  catch { throw new Refusal('INVALID_POLICY') }
}

function timeoutMs(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1_000 || value > 600_000) {
    throw new Refusal('INVALID_TIMEOUT')
  }
  return value
}

function policy(input: Record<string, unknown>, environment?: string) {
  const rates: Record<string, Rate> = Object.create(null) as Record<string, Rate>
  for (const [model, value] of Object.entries(record(input.rates ?? {}))) {
    if (!/^[a-z0-9.-]{1,80}$/u.test(model)) throw new Refusal('INVALID_MODEL')
    const row = record(value)
    const rate = { context: units(row.context, 1), input: units(row.input, 1), output: units(row.output, 1) }
    reservation(rate)
    rates[model] = rate
  }
  return {
    rates, concurrency: units(input.concurrency ?? 4, 1),
    cap: input.budgetCap == null ? null : units(input.budgetCap),
    minBytes: units(input.minBytes ?? 2 ** 30),
    probeTimeoutMs: timeoutMs(input.probeTimeoutMs, 30_000),
    startupTimeoutMs: timeoutMs(input.startupTimeoutMs, 60_000),
    configured: environment !== undefined || ['directory', 'digest', 'checkout', 'publicKey', 'trustDomain'].some(key => key in input),
    release: () => {
      if ('checkout' in input || 'publicKey' in input || 'trustDomain' in input) throw new Refusal('CHECK_RELEASE_PATHS')
      const directory = location('directory' in input ? input.directory : environment)
      const digest = 'digest' in input ? input.digest : basename(directory)
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw new Refusal('CHECK_RELEASE_PATHS')
      return { directory, digest }
    },
  }
}

async function checkModels(config: ReturnType<typeof policy>, credential: ReturnType<typeof credentials>) {
  const models = Object.keys(config.rates)
  const first = models[0]
  if (!first) throw new Refusal('CONFIGURE_TARIFF')
  for (const name of models) await requireCredential(credential, name)
  return models.includes('deepseek-flash') ? 'deepseek-flash' : first
}

function publishPolicy(path: string, config: ReturnType<typeof policy>) {
  const source = JSON.stringify({
    ...(config.configured ? config.release() : {}), rates: config.rates,
    budgetCap: config.cap, concurrency: config.concurrency, minBytes: config.minBytes,
    probeTimeoutMs: config.probeTimeoutMs, startupTimeoutMs: config.startupTimeoutMs,
  }) + '\n'
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, source, { flag: 'wx', mode: 0o600, flush: true })
    // Publish only a complete file and never replace a concurrent first configuration.
    linkSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
  return source
}

type TestProvider = Required<Pick<Parameters<typeof listen>[1], 'credential' | 'transport'>>
const restartMessage = 'Restart the entire launcher to apply policy.json. '
  + 'Restarting one instance leaves the proxy and ledger budget unchanged.'

/** Serve serialized local IPC. Call close on signals, EOF and application exit.
 * Use `configure` with a first-run `policy` object and an existing host credential.
 * Before setup, `list.releaseCandidates` contains verified versions. Submit the selected directory and digest
 * together in `configure.policy`. The persisted binding is checked before every verify and start.
 * `probe` checks the requested model offline unless `live: true` requests one metered call.
 * A null `connected` means no call was made. Check `usage` for pending debits after a failed live probe.
 * Only start and live probes open the writer and listener. Later edits require a full launcher restart.
 * @param root - Trusted private data root, outside every workspace.
 * @param memory - Headless Linux opt-in to the file named by `GIS_LAUNCHER_ENV_FILE`.
 * @returns Command handler, credential and rate probe, host-only Messages transport and shutdown method.
 */
export function launcher(root: string, memory = false): Promise<ReturnType<typeof serve>> {
  return Promise.try(() => serve(root, memory, 'release'))
}

/** Test-only IPC entry. Never selected by policy, command payloads or environment.
 * @param root - Private test instance storage.
 * @param memory - Explicit Linux memory credential opt-in.
 * @param provider - Optional isolated keychain and transport for offline tests.
 * @returns Launcher bound exclusively to the public fixture build.
 */
export function testLauncher(root: string, memory = false, provider?: TestProvider): Promise<ReturnType<typeof serve>> {
  return Promise.try(() => serve(root, memory, 'dev-test', provider))
}

function serve(root: string, memory: boolean, domain: Domain, provider?: TestProvider): {
  dispatch: (input: unknown) => Promise<unknown>
  restartWarning: () => string | undefined
  probe: (model: string, live?: boolean) => Promise<{ credential: boolean; rate: boolean; connected: boolean | null }>
  messages: (id: string, requestId: string, body: string, signal: AbortSignal) => Promise<Response>
  exited: (id: string) => Promise<void> | undefined
  close: () => Promise<void>
} {
  if (memory && process.platform !== 'linux') throw new Refusal('MEMORY_REQUIRES_LINUX')
  const credential = provider?.credential ?? credentials(memory)
  const store = instances(root)
  const path = join(root, 'policy.json')
  const directory = join(root, 'host')
  let source = readPolicy(path)
  const locations = hostLocations(root)
  let config = policy(parsePolicy(source), source === undefined ? undefined : locations.environment)
  let runtime: { ledger: Ledger; proxy: Awaited<ReturnType<typeof listen>> } | undefined

  function restartWarning() {
    try { return readPolicy(path) === source ? undefined : restartMessage }
    catch { return restartMessage }
  }
  function requireCurrent() {
    if (restartWarning()) throw new Refusal('FULL_LAUNCHER_RESTART_REQUIRED')
  }
  function usage() {
    const totals = runtime?.ledger.summary() ?? Ledger.history(directory, config.cap)
    const warning = restartWarning()
    return { ...totals, fullLauncherRestartRequired: !!warning, ...(warning && { warning }) }
  }
  async function startProxy() {
    requireCurrent()
    if (runtime) return runtime.proxy
    const ledger = new Ledger(directory, config.cap)
    const proxy = await listen(ledger, { ...config, ...(provider ?? { credential }) }).catch((error: unknown) => {
      ledger.close()
      throw error
    })
    runtime = { ledger, proxy }
    requireCurrent()
    return proxy
  }
  async function probe(model: unknown, live = false) {
    requireCurrent()
    if (config.configured) {
      const { directory, digest } = config.release()
      inspectRelease(directory, domain, digest)
    } else if (locations.environment !== undefined) discoverReleases(locations, domain)
    if (typeof model !== 'string' || !Object.hasOwn(config.rates, model)) throw new Refusal('CONFIGURE_TARIFF')
    await requireCredential(credential, model)
    if (live) await probeModel(await startProxy(), model, config.probeTimeoutMs)
    else requireCurrent()
    return { credential: true, rate: true, connected: live ? true : null }
  }
  const running = new Map<string, ReturnType<typeof supervise> & { token: string }>()
  const failed = new Set<string>()
  const stopping = new Set<string>()
  function edit<T>(change: () => T) {
    return runtime ? change() : Ledger.whileIdle(directory, change)
  }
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
      case 'configure': {
        requireCurrent()
        if (source !== undefined) throw new Refusal('POLICY_ALREADY_CONFIGURED')
        const fields = record(msg.policy)
        if (Object.keys(fields).some(key => !['directory', 'digest', 'rates', 'budgetCap', 'concurrency', 'minBytes',
          'probeTimeoutMs', 'startupTimeoutMs'].includes(key))) {
          throw new Refusal('INVALID_POLICY')
        }
        let selection = { ...fields }
        if (!('directory' in fields)) {
          const candidates = discoverReleases(locations, domain)
          if (candidates.length > 1 && !('digest' in fields)) throw new Refusal('RELEASE_SELECTION_REQUIRED')
          const chosen = 'digest' in fields ? candidates.find(item => item.digest === fields.digest) : candidates[0]
          if (!chosen && 'digest' in fields) throw new Refusal('RELEASE_DIGEST_MISMATCH')
          if (chosen) selection = { ...fields, directory: chosen.directory, digest: chosen.digest }
        }
        const initial = policy(selection)
        if (initial.configured) {
          try {
            if (!packOptions(initial.release(), domain).length) throw new Refusal('PACK_SET_INVALID')
          } catch (error) {
            if (error instanceof Refusal) throw error
            throw new Refusal('CHECK_RELEASE_PATHS')
          }
        }
        await checkModels(initial, credential)
        requireCurrent()
        source = publishPolicy(path, initial)
        config = initial
        return { configured: true }
      }
      case 'probe': return probe(msg.model, msg.live === true)
      case 'gis-doctor': {
        const selection = doctorSelection(msg)
        const native = process.platform === 'win32' ? await credentialStatus() : undefined
        const diagnosis = doctor(modeOf(msg.mode), root, config.minBytes, undefined, memory, { ...selection, credential: native })
        let refreshFailed = false
        for (const [id, host] of running) {
          if (stopping.has(id)) continue
          try { host.refreshDoctor(native) }
          catch { refreshFailed = true }
        }
        if (refreshFailed) throw new Refusal('CHECK_INSTANCE_DOCTOR_SNAPSHOT')
        return diagnosis
      }
      case 'list': return { selected: store.selected(), instances: store.list(), running: [...running.keys()],
        cleanupFailed: [...failed], usage: usage(),
        releaseCandidates: config.configured ? [] : discoverReleases(locations, domain),
        packOptions: config.configured ? packOptions(config.release(), domain) : [] }
      case 'usage': return usage()
    }
    if (msg.action === 'start') requireCurrent()
    const id = instanceId(msg.id ?? store.selected())
    if (msg.action === 'stop') return stop(id)
    if (msg.action === 'select') return edit(() => store.select(id))
    if (running.has(id) || failed.has(id)) throw new Refusal('INSTANCE_BUSY')
    switch (msg.action) {
      case 'create': return edit(() => store.create(id, msg))
      case 'update': return edit(() => store.update(id, msg))
      case 'delete':
        if (msg.id !== id) throw new Refusal('EXPLICIT_ID_REQUIRED')
        return edit(() => store.delete(id))
      case 'verify':
      case 'start': {
        const settings = store.get(id)
        const dir = store.path(id)
        const deployment = join(dir, 'pack-config.json')
        const packConfigPath = lstatSync(deployment, { throwIfNoEntry: false }) ? deployment : undefined
        const release = config.release()
        const authorize = msg.authorizeGeoaiDev === true
        if (msg.action === 'verify') return compose(release, settings.packs, authorize, domain, packConfigPath, dir)
        if (settings.mode === 'native' && process.platform !== 'linux') throw new Refusal('USE_OCI')
        const defaultModel = await checkModels(config, credential)
        const proxy = await startProxy()
        const session = proxy.issue(id)
        try {
          const host = supervise({
            credential: process.platform === 'win32' ? await credentialStatus() : undefined,
            dir, release, authorize, domain, packConfigPath, memory, config: settings, defaultModel, minBytes: config.minBytes,
            url: proxy.url, session, graceMs: 5000, readyMs: config.startupTimeoutMs,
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
  // Direct callers share the same command order as the private IPC pipe.
  let commands: Promise<void> | undefined = Promise.resolve()
  function enqueue<T>(command: () => Promise<T>): Promise<T> {
    if (!commands) return Promise.reject(new Refusal('LAUNCHER_CLOSED'))
    const result = commands.then(command)
    commands = result.then(() => undefined, () => undefined)
    return result
  }
  return {
    dispatch: input => enqueue(() => dispatch(input)),
    probe: (model, live) => enqueue(() => probe(model, live)),
    restartWarning,
    async messages(id, requestId, body, signal) {
      const host = running.get(id)
      if (!host || !runtime || stopping.has(id)) throw new Refusal('NOT_RUNNING')
      await host.ready
      return fetch(runtime.proxy.url + '/v1/messages', {
        method: 'POST', redirect: 'error', signal, body,
        headers: { authorization: 'Bearer ' + host.token, 'x-deepseek-harness-request-id': requestId },
      })
    },
    exited: (id: string) => running.get(id)?.exit,
    async close() {
      const pending = commands
      commands = undefined
      await pending
      const stops = await Promise.allSettled([...running.keys()].map(stop))
      try { await runtime?.proxy.close() }
      finally { runtime?.ledger.close() }
      if (failed.size || stops.some(item => item.status === 'rejected')) throw new Refusal('CHECK_CLEANUP_LOG')
    },
  }
}
