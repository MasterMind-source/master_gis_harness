/// <reference lib="es2025.promise" />
/** One serial command owner for instance settings, host processes and the shared budget. */
import { lstatSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isPipe, record, Refusal } from './common.ts'
import { credentials, credentialStatus, initializeCredential, requireCredential } from './credentials.ts'
import { discoverReleases, type ReleaseLocations } from './discovery.ts'
import { doctor } from './doctor.ts'
import { doctorSelection, instanceId, instances, modeOf } from './instances.ts'
import { Ledger } from './ledger.ts'
import { compose, packOptions } from './packs.ts'
import { packSwitches, previewSwitch, selection } from './pack-switch.ts'
import { parsePolicy, policySettings, policyStore } from './policy-store.ts'
import { reservation, resolveVisionModelRate } from './pricing.ts'
import { listen, probeModel } from './proxy.ts'
import { inspectRelease, type Domain } from './release.ts'
import { supervise, superviseReplacement } from './supervisor.ts'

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

function policy(input: Record<string, unknown>, environment?: string) {
  const { budgetCap, ...settings } = policySettings(input)
  return {
    ...settings, cap: budgetCap,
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

type TestProvider = Required<Pick<Parameters<typeof listen>[1], 'credential' | 'transport'>>
const restartMessage = 'Restart the entire launcher to apply policy.json. '
  + 'Restarting one instance leaves the proxy and ledger budget unchanged.'

function requireNativePipe() {
  if (process.argv[3] !== 'serve' || process.env.GIS_LAUNCHER_NATIVE_PIPE !== '1' || !isPipe(0) || !isPipe(1)) {
    throw new Refusal('PRIVATE_PIPES_REQUIRED')
  }
}

/** Serve serialized local IPC. Call close on signals, EOF and application exit.
 * Use `configure` with a first-run `policy` object and an existing host credential.
 * `credential-status` checks the native store. `init-credential` accepts a key only over the CLI's private serve pipe.
 * Before setup, `list.releaseCandidates` contains verified versions. Submit the selected directory and digest
 * together in `configure.policy`. The persisted binding is checked before every verify and start.
 * Set `configure.policy.webSearch` with an exact model in `rates`, `maxUses`, and `unitPriceNanoUsd` to enable metered search.
 * `policy.publicDatasetDownloadPolicy` defaults to `bounded-auto` for new and older policies.
 * Set it to `ask` in `configure` or `update-policy` to require approval for public dataset downloads.
 * Invalid values return `INVALID_PUBLIC_DATASET_DOWNLOAD_POLICY`.
 * `get-policy` returns saved settings with defaults and their SHA-256 revision. Send `update-policy`
 * with `expectedRevision` and a `policy` patch for the two timeouts, concurrency, minimum disk bytes
 * or public dataset download authorization.
 * A stale revision returns `POLICY_REVISION_MISMATCH`. Read the current policy before retrying.
 * `status` returns instances and usage. Use `list` to refresh verified release candidates and pack options.
 * `preview-pack-switch` compares saved and requested `packs` without provisioning authoring storage.
 * `switch-packs` reserves a running instance and returns a pending operationId. Poll `operation-status`
 * with that UUID. A busy Host stays open. Unverified shutdown or interrupted recovery requires inspection
 * of the private pack-switch.json and instance logs before another launch. Shutdown waits for switches.
 * The desktop's private serve pipe can take the replacement Host's workbench grant once by operationId
 * after completion or rollback. Status replies carry only progress.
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
  const switches = packSwitches(store)
  const policies = policyStore(root)
  const directory = join(root, 'host')
  let source = policies.readSource()
  const locations = hostLocations(root)
  let config = policy(parsePolicy(source), source === undefined ? undefined : locations.environment)
  let runtime: { ledger: Ledger; proxy: Awaited<ReturnType<typeof listen>> } | undefined

  function restartWarning() {
    try { return policies.readSource() === source ? undefined : restartMessage }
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
  type Settings = ReturnType<typeof store.get>
  const running = new Map<string, ReturnType<typeof supervise> & {
    token: string
    settings: Settings
    switchOperationId?: string
  }>()
  const failed = new Set<string>()
  const stopping = new Set<string>()
  function status() {
    return { selected: store.selected(), instances: store.list(), running: [...running.keys()],
      cleanupFailed: [...failed], usage: usage() }
  }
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
  function deploymentFile(dir: string) {
    const deployment = join(dir, 'pack-config.json')
    return lstatSync(deployment, { throwIfNoEntry: false }) ? deployment : undefined
  }
  async function start(id: string, authorize: boolean, replacement?: { settings: Settings; operationId: string }) {
    requireCurrent()
    const settings = store.get(id)
    if (replacement && JSON.stringify(settings) !== JSON.stringify(replacement.settings)) throw new Refusal('DEPLOYMENT_CHANGED')
    const dir = store.path(id)
    const release = config.release()
    if (settings.mode === 'native' && process.platform !== 'linux') throw new Refusal('USE_OCI')
    const defaultModel = await checkModels(config, credential)
    const proxy = await startProxy()
    if (!replacement) switches.guard(id, authorize)
    const session = proxy.issue(id)
    let host: ReturnType<typeof supervise> | undefined
    try {
      const launch = {
        credential: process.platform === 'win32' ? await credentialStatus() : undefined,
        dir, release, authorize, domain, packConfigPath: deploymentFile(dir), memory,
        config: { ...settings, publicDatasetDownloadPolicy: config.publicDatasetDownloadPolicy },
        ...(config.semanticQa && { semanticQa: JSON.stringify({
          policy: config.semanticQa, reservationNanoUsd: reservation(resolveVisionModelRate(config.semanticQa.model, config.rates)),
        }) }),
        ...(config.webSearch && { webSearch: config.webSearch }),
        defaultModel, minBytes: config.minBytes, url: proxy.url, session, graceMs: 5000, readyMs: config.startupTimeoutMs,
      }
      host = replacement ? await superviseReplacement(launch) : supervise(launch)
      const ready = await host.ready
      if (replacement) await host.checkHealth(config.probeTimeoutMs)
      const live = { ...host, token: session.token, settings, ...(replacement && { switchOperationId: replacement.operationId }) }
      running.set(id, live)
      void host.exit.then(async () => {
        if (running.get(id) !== live || stopping.has(id)) return
        try { await stop(id) }
        catch { process.stderr.write('DSH cleanup failed. Check the instance log.\n') }
      })
      return { id, ...ready }
    } catch (error) {
      try {
        if (host) await host.stop()
        else await session.revoke()
      } catch {
        failed.add(id)
        throw new Refusal('CHECK_CLEANUP_LOG')
      }
      if (error instanceof Refusal && error.code === 'CHECK_CLEANUP_LOG') failed.add(id)
      throw error
    }
  }
  function takeWorkbenchReload(operationId: unknown) {
    requireNativePipe()
    const result = switches.status(operationId)
    if (result.state !== 'completed' && result.state !== 'rolled-back') return null
    for (const [id, host] of running) {
      if (host.switchOperationId !== result.operationId || stopping.has(id) || switches.busy(id)) continue
      const grant = host.takeWorkbenchGrant()
      if (grant) return { id, ...grant }
    }
    return null
  }
  async function dispatch(input: unknown) {
    const msg = record(input)
    switch (msg.action) {
      case 'credential-status': return credentialStatus()
      case 'init-credential': {
        const key = msg.key
        delete msg.key
        requireNativePipe()
        return initializeCredential(typeof key === 'string' ? key : '')
      }
      case 'configure': {
        requireCurrent()
        if (source !== undefined) throw new Refusal('POLICY_ALREADY_CONFIGURED')
        const fields = record(msg.policy)
        if (Object.keys(fields).some(key => !['directory', 'digest', 'rates', 'visionModels', 'semanticQa', 'webSearch', 'budgetCap', 'concurrency', 'minBytes',
          'probeTimeoutMs', 'startupTimeoutMs', 'publicDatasetDownloadPolicy'].includes(key))) {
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
        const { configured, release, cap, ...settings } = initial
        source = policies.configure({ ...(configured ? release() : {}), ...settings, budgetCap: cap })
        config = initial
        return { configured: true }
      }
      case 'get-policy': return policies.get()
      case 'operation-status': return switches.status(msg.operationId)
      case 'take-workbench-reload': return takeWorkbenchReload(msg.operationId)
      case 'update-policy': {
        if (switches.switching) throw new Refusal('INSTANCE_BUSY')
        // The standalone CLI supplies both flags to every action.
        if (Object.keys(msg).some(key => !['action', 'expectedRevision', 'policy', 'live', 'authorizeGeoaiDev'].includes(key))) {
          throw new Refusal('INVALID_POLICY')
        }
        return policies.update(msg.expectedRevision, msg.policy)
      }
      case 'probe': return probe(msg.model, msg.live === true)
      case 'gis-doctor': {
        const selection = doctorSelection(msg)
        const native = process.platform === 'win32' ? await credentialStatus() : undefined
        const diagnosis = doctor(modeOf(msg.mode), root, config.minBytes, undefined, memory, { ...selection, credential: native })
        const refreshes: Promise<boolean>[] = []
        for (const [id, host] of running) {
          if (stopping.has(id) || switches.busy(id)) continue
          refreshes.push(host.refreshDoctor())
        }
        if ((await Promise.all(refreshes)).includes(false)) throw new Refusal('CHECK_INSTANCE_DOCTOR_SNAPSHOT')
        return diagnosis
      }
      case 'status': return status()
      case 'list': return { ...status(),
        releaseCandidates: config.configured ? [] : discoverReleases(locations, domain),
        packOptions: config.configured ? packOptions(config.release(), domain) : [] }
      case 'usage': return usage()
    }
    if (msg.action === 'start') requireCurrent()
    const id = instanceId(msg.id ?? store.selected())
    if (switches.busy(id)) throw new Refusal('INSTANCE_BUSY')
    if (msg.action === 'stop') return stop(id)
    if (msg.action === 'preview-pack-switch' || msg.action === 'switch-packs') {
      requireCurrent()
      const previous = store.get(id)
      const request = selection(previous, msg)
      const release = config.release()
      const host = running.get(id)
      if (host && (host.releaseDigest !== release.digest || JSON.stringify(previous) !== JSON.stringify(host.settings))) {
        throw new Refusal('DEPLOYMENT_CHANGED')
      }
      if (msg.action === 'preview-pack-switch') {
        const dir = store.path(id)
        return previewSwitch(release, domain, dir, deploymentFile(dir), previous, request)
      }
      if (!host || stopping.has(id)) throw new Refusal('NOT_RUNNING')
      switches.guard(id, host.settings.packs.includes('gis-pack-geoai-dev'))
      if (request.target.packs.some(pack => !host.installedPacks.includes(pack))) throw new Refusal('PACK_SET_INVALID')
      const receipt = switches.reserve(id, host.releaseDigest, previous, request, {
        freeze: operation => host.freeze(operation, config.probeTimeoutMs),
        stop: () => stop(id),
        async start(settings, authorize): Promise<void> {
          await start(id, authorize, { settings, operationId: receipt.operationId })
        },
        cleanupFailed: () => failed.has(id),
      })
      host.advanceDoctorGeneration()
      return receipt
    }
    if (msg.action === 'select') return edit(() => store.select(id))
    if (running.has(id) || failed.has(id)) throw new Refusal('INSTANCE_BUSY')
    switch (msg.action) {
      case 'create': return edit(() => store.create(id, msg))
      case 'update': return edit(() => {
        switches.guard(id)
        return store.update(id, msg)
      })
      case 'delete':
        if (msg.id !== id) throw new Refusal('EXPLICIT_ID_REQUIRED')
        return edit(() => {
          switches.guard(id)
          return store.delete(id)
        })
      case 'verify': {
        const dir = store.path(id)
        return compose(config.release(), store.get(id).packs, msg.authorizeGeoaiDev === true, domain, deploymentFile(dir), dir)
      }
      case 'start': return start(id, msg.authorizeGeoaiDev === true)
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
      if (!host || !runtime || stopping.has(id) || switches.busy(id)) throw new Refusal('NOT_RUNNING')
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
      await switches.drain()
      const stops = await Promise.allSettled([...running.keys()].map(stop))
      try { await runtime?.proxy.close() }
      finally { runtime?.ledger.close() }
      if (failed.size || stops.some(item => item.status === 'rejected')) throw new Refusal('CHECK_CLEANUP_LOG')
    },
  }
}
