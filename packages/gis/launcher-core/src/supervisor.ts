/** Own DSH readiness, process lifetime and a metadata-only instance log. */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join } from 'node:path'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resourceBrokerPath } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { createPrivateFile, hostEnv, privateDir, readPrivate, record, Refusal, trustedPython } from './common.ts'
import { FreezeClient } from './bridge.ts'
import { reap } from './containers.ts'
import type { DevExtensionStorage } from './dev-extensions.ts'
import { credentialStatus, type CredentialStatus } from './credentials.ts'
import { doctor } from './doctor.ts'
import { prepare, type Release } from './packs.ts'
import type { LauncherDatasetDownloadPolicy } from './policy-store.ts'
import type { WebSearch } from './pricing.ts'
import type { Domain } from './release.ts'
import { replaceJson, type settings } from './instances.ts'

type Launch = {
  dir: string
  release: Release
  domain: Domain
  authorize: boolean
  packConfigPath?: string | undefined
  memory?: boolean
  credential?: CredentialStatus | undefined
  config: ReturnType<typeof settings> & { publicDatasetDownloadPolicy?: LauncherDatasetDownloadPolicy }
  semanticQa?: string
  /** Approved search model and per-call cap. Omission disables search in the child. */
  webSearch?: Pick<WebSearch, 'model' | 'maxUses'>
  defaultModel: string
  minBytes: number
  url: string
  session: { token: string; revoke(): Promise<void> }
  graceMs: number
  readyMs: number
}

const profile = 'gis-core'
const doctorTtlMs = 60_000
const doctorRefreshMs = doctorTtlMs / 2
const doctorRetryMs = 10_000

function deploymentEnv() {
  const { GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: tier } = process.env
  if (digest !== undefined && !/^[0-9a-f]{64}$/u.test(digest)) throw new Refusal('INVALID_QGIS_DIGEST')
  if (tier !== undefined && tier !== '6') throw new Refusal('INVALID_SCIENTIFIC_MEMORY_TIER')
  return { GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: tier }
}

function instancePaths(dir: string, devExtensions: DevExtensionStorage | undefined) {
  const identities = new Set<string>()
  function claim(path: string) {
    const { dev, ino } = statSync(path, { bigint: true })
    const identity = `${dev}:${ino}`
    if (identities.has(identity)) throw new Refusal('UNSAFE_DIRECTORY')
    identities.add(identity)
  }
  if (devExtensions) {
    for (const path of [devExtensions.root, devExtensions.keyDirectory, devExtensions.extensions.storeRoot]) claim(path)
  }
  function sibling(name: string) {
    const path = join(dir, name)
    privateDir(path)
    const canonical = realpathSync(path)
    // Distinct direct children exclude nesting. Also reject aliases through bind mounts.
    if (dirname(canonical) !== dir) throw new Refusal('UNSAFE_DIRECTORY')
    claim(canonical)
    return canonical
  }
  const workspace = sibling('workspace')
  // The filesystem backend splits DSH_FS_READ_ROOTS on the platform path delimiter.
  if (workspace.includes(delimiter)) throw new Refusal('UNSAFE_DIRECTORY')
  // Studio reads approved registry documents from the instance's sibling assets directory.
  const assets = sibling('assets')
  return { workspace, home: sibling('home'), logs: sibling('logs'),
    assets, imports: sibling('asset-imports') }
}

/** Bind the GIS workspace in the v2 JSON unit before the Host opens it. */
function bindWorkspace(home: string, workspace: string): void {
  const storages = join(home, 'storages')
  privateDir(storages)
  const path = join(storages, 'workspace.json')
  const unit = { name: 'workspace', version: 2 }
  const document = lstatSync(path, { throwIfNoEntry: false })
    ? record(JSON.parse(readPrivate(path, 'CHECK_POLICY_STORAGE_AND_INSTANCE')))
    : {
      unit,
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    }
  const header = record(document.unit)
  const state = record(document.global)
  const tables = record(document.tables)
  const workspaces = record(tables.workspaces)
  const workspaceIds: readonly unknown[] | undefined = Array.isArray(state.workspaceIds) ? state.workspaceIds : undefined
  // An unfinished registry bootstrap still owns recovery of historical sessions.
  if (header.name !== unit.name || header.version !== unit.version || state.initialized !== true
    || !workspaceIds?.every((id): id is string => typeof id === 'string' && Object.hasOwn(workspaces, id))) {
    throw new Refusal('CHECK_POLICY_STORAGE_AND_INSTANCE')
  }
  const existing = workspaceIds.find(id => record(workspaces[id]).path === workspace)
  if (existing !== undefined) {
    if (state.defaultWorkspaceId !== existing) {
      replaceJson(path, { ...document, global: { ...state, defaultWorkspaceId: existing } })
    }
    return
  }
  const id = randomUUID()
  const now = new Date().toISOString()
  const entry = { path: workspace, title: basename(workspace), sessionIds: [], createdAt: now, updatedAt: now }
  replaceJson(path, {
    ...document,
    global: { ...state, workspaceIds: [id, ...workspaceIds], defaultWorkspaceId: id },
    tables: { ...tables, workspaces: { ...workspaces, [id]: entry } },
  })
}

function group(pid: number, signal: NodeJS.Signals | 0) {
  try { return process.kill(-pid, signal) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function terminate(child: ChildProcess, exit: Promise<void>, graceMs: number) {
  const pid = child.pid
  if (!pid) return
  const windows = process.platform === 'win32'
  if (windows) {
    // Closing stdin first can lose the tree root. Never target a departed parent's reusable PID.
    if (child.exitCode !== null || child.signalCode !== null) throw new Refusal('PROCESS_TREE_UNCONFIRMED')
    const { stderr } = await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'],
      { env: hostEnv(), windowsHide: true, timeout: 10_000 })
    if (stderr.trim()) throw new Refusal('PROCESS_TREE_UNCONFIRMED')
  } else {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin?.end()
      await Promise.race([exit, delay(graceMs, undefined, { ref: false })])
    }
    if (group(pid, 0)) group(pid, 'SIGKILL')
  }
  await Promise.race([exit, delay(5000, undefined, { ref: false }).then(() => { throw new Refusal('PROCESS_REMAINS') })])
  if (!windows) {
    for (let i = 0; i < 100 && group(pid, 0); i++) await delay(20)
    if (group(pid, 0)) throw new Refusal('PROCESS_GROUP_REMAINS')
  }
}

type Inputs = Omit<Launch, 'session' | 'url'>
type DoctorInputs = Pick<Inputs, 'config' | 'minBytes' | 'memory' | 'authorize'>

function report(launch: DoctorInputs, dir: string, workspace: string, forLaunch: boolean,
  credential?: CredentialStatus, checkpoint?: (ociProbeCleanupFailure?: string) => void) {
  const { config } = launch
  // The oldest checks in the report share its freshness limit.
  const observedAt = Date.now()
  const { schemaVersion, profiles, capabilities, ready, degraded, mode, engine, packs, broker } =
    doctor(config.mode, dir, launch.minBytes, undefined, launch.memory, {
      engine: config.engine, packs: config.packs, workspace, authoringAuthorized: launch.authorize, forLaunch, credential,
      ...(checkpoint && { checkpoint }),
    })
  return { schemaVersion, observedAt, ttlMs: doctorTtlMs, profiles, capabilities, ready, degraded, mode, engine, packs, broker }
}

class BrokerLaunchRefusal extends Refusal {
  constructor(code: string, message: string) {
    super(code, 409)
    this.message = message
  }
}

function plan(launch: Inputs) {
  const { config } = launch
  const deployment = deploymentEnv()
  const { overlay, verified, devExtensions } = prepare(launch.release, config.packs, launch.authorize, launch.domain,
    launch.packConfigPath, launch.dir, 'launch')
  privateDir(launch.dir)
  const dir = realpathSync(launch.dir)
  const { workspace, home, logs, assets, imports } = instancePaths(dir, devExtensions)
  const initial = report(launch, dir, workspace, true, launch.credential)
  const { reason, remediation } = initial.capabilities.core_vector_table
  if (reason.code === 'BROKER_QUARANTINED' || reason.code === 'BROKER_EXHAUSTED') {
    throw new BrokerLaunchRefusal(reason.code, `${reason.message} ${remediation}`)
  }
  return { deployment, overlay, verified, dir, workspace, home, logs, assets, imports, initial }
}

type Job = { action: 'plan'; inputs: Inputs } | { action: 'reap'; engine: string; workspace: string }
  | { action: 'doctor'; inputs: DoctorInputs; dir: string; workspace: string; cancelled: Int32Array }
type Result = {
  plan?: ReturnType<typeof plan>
  doctor?: ReturnType<typeof report>
  ociProbeCleanupFailure?: string
  error?: string
  brokerMessage?: string
}

async function runJob(data: unknown): Promise<Result> {
  const { action, inputs, engine, dir, workspace, cancelled } = record(data)
  // The parent constructs jobs from validated launcher settings and canonical instance paths.
  if (action === 'plan') return { plan: plan(record(inputs) as Inputs) }
  if (action === 'reap' && typeof engine === 'string' && typeof workspace === 'string') {
    reap(engine, workspace)
    return {}
  }
  if (action === 'doctor' && typeof dir === 'string' && typeof workspace === 'string' && cancelled instanceof Int32Array) {
    let ociProbeCleanupFailure: string | undefined
    const checkpoint = (failure?: string) => {
      ociProbeCleanupFailure ??= failure
      if (Atomics.load(cancelled, 0)) throw new Refusal('DOCTOR_REFRESH_CANCELLED')
    }
    checkpoint()
    const credential = process.platform === 'win32' ? await credentialStatus() : undefined
    try {
      const doctor = report(record(inputs) as DoctorInputs, dir, workspace, false, credential, checkpoint)
      return { doctor, ...(ociProbeCleanupFailure && { ociProbeCleanupFailure }) }
    } catch (error) {
      if (ociProbeCleanupFailure) return { error: ociProbeCleanupFailure }
      throw error
    }
  }
  throw new Refusal('CHECK_SUPERVISOR')
}

// The signed verifier, Doctor and container CLI use synchronous system calls.
// Keep the child and its proxy grant on the IPC thread while these run.
const data: unknown = workerData
const port = parentPort
if (port && data && typeof data === 'object' && 'gisSupervisor' in data) {
  void runJob(data.gisSupervisor).then((result) => {
    port.postMessage(result)
  }, (error: unknown) => {
    port.postMessage({ error: error instanceof Refusal ? error.code : 'CHECK_SUPERVISOR',
      ...(error instanceof BrokerLaunchRefusal && { brokerMessage: error.message }) })
  })
}

function background(job: Job): Promise<Result> {
  return new Promise((resolve, reject) => {
    const env = hostEnv()
    for (const key of ['GIS_LAUNCHER_PYTHON', 'GIS_LAUNCHER_PYTHON_SHA256', 'GIS_RESOURCE_BROKER_DB',
      'GIS_QGIS_PROCESSING_SHA256', 'GIS_SCIENTIFIC_MEMORY_TIER_GIB']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const worker = new Worker(new URL(import.meta.url), { workerData: { gisSupervisor: job }, env, execArgv: [] })
    let result: Result | undefined
    let failed = false
    worker.once('message', (value: Result) => { result = value })
    worker.once('error', () => { failed = true })
    worker.once('exit', (code) => {
      if (failed || code || !result || result.error) {
        const reason = result?.ociProbeCleanupFailure ?? result?.error ?? 'CHECK_SUPERVISOR'
        reject(result?.brokerMessage ? new BrokerLaunchRefusal(reason, result.brokerMessage) : new Refusal(reason))
      } else resolve(result)
    })
  })
}

/** Prepare a replacement without blocking IPC. An unconfirmed OCI probe or binding blocks rollback.
 * @param launch - Instance settings and the fresh proxy grant.
 * @returns Same child ownership and cleanup obligations as supervise.
 */
export async function superviseReplacement(launch: Launch): Promise<ReturnType<typeof supervise>> {
  const { session: _session, url: _url, ...inputs } = launch
  try {
    const prepared = (await background({ action: 'plan', inputs })).plan
    if (!prepared) throw new Refusal('CHECK_SUPERVISOR')
    return spawnHost(launch, prepared)
  } catch (error) {
    if (inputs.config.mode === 'oci') {
      // No child owns cleanup yet. A failed probe can also leave a probe container
      // outside the task reaper's scope.
      try { await background({ action: 'reap', engine: inputs.config.engine, workspace: join(inputs.dir, 'workspace') }) }
      catch { throw new Refusal('CHECK_CLEANUP_LOG') }
      if (!(error instanceof Refusal) || ['OCI_PROBE_CLEANUP_FAILED', 'OCI_PROBE_FAILED', 'CHECK_SUPERVISOR'].includes(error.code)) {
        throw new Refusal('CHECK_CLEANUP_LOG')
      }
    }
    throw error
  }
}

/** Probe the instance volume and selected sandbox at launch, periodically and on explicit rechecks.
 * The instance receives a private, bounded capability report with a one-minute lifetime.
 * Failed refreshes leave the last observation to expire. Exit invalidates the report and cancels the probe.
 * The Host starts with the isolated workspace registered as its durable default.
 * OCI launch requires a successful probe on the same engine binding the worker will use.
 * Zero Broker RAM refuses launch before the Host starts, with an offline recovery reference.
 * Only accept a complete DSH readiness line. Arbitrary stdout and stderr never enter the archive.
 * @param launch - Trusted paths and ephemeral session grant.
 * @returns Readiness, loopback health exchange, one-use native handoff, live Doctor refresh, signed inventory and exit notification.
 * A busy freeze leaves admission open. Unknown outcomes require operator intervention. Idempotent stop
 * resolves only after revocation, process termination, Doctor drain, any OCI reap and private file cleanup succeed.
 * Unconfirmed OCI probe cleanup blocks verification for the lifetime of the Host.
 */
export function supervise(launch: Launch): ReturnType<typeof spawnHost> {
  return spawnHost(launch, plan(launch))
}

function spawnHost(launch: Launch, prepared: ReturnType<typeof plan>) {
  const { config, session, minBytes, memory, authorize } = launch
  const { deployment, overlay, verified, dir, workspace, home, logs, assets, imports, initial } = prepared
  const id = randomUUID()
  const patch = join(dir, id + '.yml')
  const snapshot = join(dir, id + '.doctor.json')
  const started = new Date().toISOString()
  const events = ['starting']
  const python = trustedPython()
  const env = {
    ...hostEnv(), ...deployment, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    DSH_FS_READ_ROOTS: workspace, GIS_WORKSPACE_ROOT: workspace,
    GIS_ASSET_ROOT: assets, GIS_ASSET_IMPORT_ROOT: imports, GIS_DOCTOR_SNAPSHOT: snapshot,
    GIS_QGIS_INSTANCE_BINDING: JSON.stringify({ trustedRoots: [workspace], registryRoot: assets }),
    GIS_RESOURCE_BROKER_DB: resourceBrokerPath(python),
    GIS_SANDBOX_MODE: config.mode === 'oci' ? 'L1_OCI' : 'L1_BWRAP', GIS_OCI_ENGINE: config.engine,
    GIS_SESSION_TOKEN: session.token, DEEPSEEK_BASE_URL: launch.url,
    GIS_PUBLIC_DATASET_DOWNLOAD_POLICY: config.publicDatasetDownloadPolicy ?? 'bounded-auto',
    ...(launch.webSearch && {
      GIS_WEB_SEARCH_BASE_URL: launch.url + '/v1',
      GIS_WEB_SEARCH_MODEL: launch.webSearch.model,
      GIS_WEB_SEARCH_MAX_USES: String(launch.webSearch.maxUses),
    }),
    GIS_HOST_PYTHON: python, GIS_MAP_SEMANTIC_QA: launch.semanticQa,
  }
  const bridge = pathToFileURL(join(verified.runtime, 'packages/gis/launcher-core/lib/bridge.js')).href
  const bin = join(verified.runtime, 'apps/cli/lib/bin.js')
  const args = ['--no-global-search-paths', '--import', bridge, bin, '--profile', profile, '--patch', patch,
    '--host', '127.0.0.1', '--port', '0', '--no-open']
  const modelPatch = '\n- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: '
    + JSON.stringify(launch.defaultModel) + '\n'
  // The launcher meters requests through the Messages proxy.
  const searchPatch = '- id: web-deepseek-api\n  disabled: true\n- id: web-search-exa\n  disabled: true\n'
  bindWorkspace(home, workspace)
  const child = (() => {
    try {
      createPrivateFile(snapshot, JSON.stringify(initial) + '\n')
      writeFileSync(patch, overlay.patch + modelPatch + searchPatch
        + '- id: llm-deepseek\n  config:\n    apiKeyEnv: GIS_SESSION_TOKEN\n    visionMode: inline-only\n',
      { mode: 0o600, flag: 'wx' })
      return spawn(process.execPath, args, { env, cwd: workspace, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) {
      rmSync(snapshot, { force: true })
      rmSync(patch, { force: true })
      throw error
    }
  })()
  child.stdin.on('error', () => { events.push('control-closed') })
  function invalidate() {
    try { rmSync(snapshot, { force: true }) }
    catch { return false }
    return true
  }
  const exit = new Promise<void>((resolve) => {
    child.once('exit', () => { resolve() })
    child.once('error', () => { if (!child.pid) resolve() })
  }).then(() => {
    void closeDoctor()
    if (!invalidate()) events.push('doctor-removal-failed')
  })
  const lines = createInterface({ input: child.stdout })
  child.stdout.on('error', () => { lines.close() })
  lines.on('error', () => { lines.close() })
  async function checkHealth(timeoutMs: number) {
    const { url, token } = await ready
    const lifetime = new AbortController()
    void exit.then(() => { lifetime.abort() })
    const response = await fetch(url + '/?token=' + token, {
      redirect: 'manual', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]),
    })
    await response.body?.cancel()
    if (child.exitCode !== null || child.signalCode !== null || response.status !== 303
      || response.headers.get('location') !== './' || !response.headers.has('set-cookie')) {
      throw new Refusal('DSH_HEALTH_FAILED')
    }
  }
  let control: FreezeClient | undefined
  async function freeze(operationId: string, timeoutMs: number): Promise<'busy' | 'frozen'> {
    if (stopping || !child.stdin.writable || child.exitCode !== null || child.signalCode !== null) {
      throw new Refusal('FREEZE_UNCONFIRMED')
    }
    control ??= new FreezeClient(session.token)
    const request = control.freeze(operationId, id)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(lost, timeoutMs)
      function clear() {
        clearTimeout(timer)
        lines.off('line', receive)
        lines.off('close', lost)
        child.stdin.off('error', lost)
        child.off('exit', lost)
      }
      function lost() {
        clear()
        reject(new Refusal('FREEZE_UNCONFIRMED'))
      }
      function receive(line: string) {
        const status = request.readReply(line)
        if (status === undefined) return
        clear()
        if (status === 'busy' || status === 'frozen') resolve(status)
        else reject(new Refusal('FREEZE_UNCONFIRMED'))
      }
      lines.on('line', receive)
      lines.once('close', lost)
      child.stdin.once('error', lost)
      child.once('exit', lost)
      child.stdin.write(request.line)
    })
  }
  let workbenchGrant: { url: string; token: string } | undefined
  const ready = new Promise<{ url: string; token: string }>((resolve, reject) => {
    let reported = false
    const timer = setTimeout(() => { reject(new Refusal('DSH_TIMEOUT')) }, launch.readyMs)
    void exit.then(() => {
      clearTimeout(timer)
      reject(new Refusal('DSH_EXITED'))
    })
    lines.on('line', (line) => {
      const match = /^dsh web: (http:\/\/127\.0\.0\.1:(\d{1,5}))\/\?token=([A-Za-z0-9_-]+)$/u.exec(line)
      if (!match?.[1] || !match[3] || Number(match[2]) < 1 || Number(match[2]) > 65535 || reported) return
      reported = true
      clearTimeout(timer)
      events.push('ready')
      workbenchGrant = { url: match[1], token: match[3] }
      resolve(workbenchGrant)
    })
  })
  async function cleanup() {
    const failures: string[] = []
    const results = await Promise.allSettled([
      closeDoctor(), Promise.try(() => session.revoke()), terminate(child, exit, launch.graceMs),
    ])
    if (results.some(row => row.status === 'rejected')) failures.push('process-or-session')
    failures.push(...doctorCleanupFailures)
    if (!invalidate()) failures.push('doctor')
    lines.close()
    child.stdout.destroy()
    child.stdin.destroy()
    if (config.mode === 'oci') {
      try { await background({ action: 'reap', engine: config.engine, workspace }) }
      catch { failures.push('oci') }
    }
    try { rmSync(patch, { force: true }) }
    catch { failures.push('patch') }
    events.push(failures.length ? 'cleanup-failed' : 'stopped')
    writeFileSync(join(logs, id + '.json'), JSON.stringify({ started, ended: new Date().toISOString(), events,
      index: overlay.digest, mode: config.mode, exit: child.exitCode, signal: child.signalCode, failures }) + '\n',
    { mode: 0o600, flag: 'wx' })
    if (failures.length) throw new Refusal('CHECK_CLEANUP_LOG')
  }
  let stopping: Promise<void> | undefined
  function takeWorkbenchGrant() {
    const grant = workbenchGrant
    workbenchGrant = undefined
    if (stopping || child.exitCode !== null || child.signalCode !== null) return undefined
    return grant
  }
  let doctorGeneration = 0
  let doctorClosed = false
  let doctorTimer: NodeJS.Timeout | undefined
  let doctorFlight: { cancelled: Int32Array; done: Promise<boolean> } | undefined
  const doctorCleanupFailures = new Set<string>()

  function scheduleDoctor(waitMs: number) {
    clearTimeout(doctorTimer)
    if (!doctorClosed) doctorTimer = setTimeout(() => { void refreshDoctor() }, waitMs).unref()
  }
  function advanceDoctorGeneration() {
    doctorGeneration++
    if (doctorFlight) Atomics.store(doctorFlight.cancelled, 0, 1)
  }
  function closeDoctor() {
    if (!doctorClosed) {
      doctorClosed = true
      clearTimeout(doctorTimer)
      advanceDoctorGeneration()
    }
    // Probes already inside a sandbox check must finish its cleanup before the worker exits.
    return doctorFlight?.done
  }
  function doctorDelay(observedAt: number) {
    return Math.max(0, Math.min(doctorRefreshMs, observedAt + doctorRefreshMs - Date.now()))
  }
  /** Join or start a probe. False indicates a failed live refresh or unconfirmed OCI probe cleanup from a discarded refresh. */
  function refreshDoctor(): Promise<boolean> {
    if (doctorClosed || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    if (doctorFlight) {
      const { cancelled, done } = doctorFlight
      return Atomics.load(cancelled, 0) ? done.then(refreshDoctor) : done
    }
    clearTimeout(doctorTimer)
    const generation = doctorGeneration
    const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    let retryAfter = doctorRetryMs
    const current = () => generation === doctorGeneration && child.exitCode === null && child.signalCode === null
    const done = background({ action: 'doctor', inputs: { config, minBytes, authorize, ...(memory !== undefined && { memory }) },
      dir, workspace, cancelled }).then(({ doctor, ociProbeCleanupFailure }) => {
      if (ociProbeCleanupFailure) doctorCleanupFailures.add(ociProbeCleanupFailure)
      if (!doctor) throw new Refusal('CHECK_SUPERVISOR')
      if (!current()) return !ociProbeCleanupFailure
      const age = Date.now() - doctor.observedAt
      if (age < 0 || age > doctor.ttlMs) throw new Refusal('CHECK_INSTANCE_DOCTOR_SNAPSHOT')
      replaceJson(snapshot, doctor)
      retryAfter = doctorDelay(doctor.observedAt)
      return true
    }).catch((error: unknown) => {
      if (config.mode === 'oci' && error instanceof Refusal
        && ['OCI_PROBE_CLEANUP_FAILED', 'OCI_PROBE_FAILED', 'CHECK_SUPERVISOR'].includes(error.code)) {
        doctorCleanupFailures.add(error.code)
        return false
      }
      if (!current()) return true
      if (!events.includes('doctor-refresh-failed')) events.push('doctor-refresh-failed')
      return false
    }).finally(() => {
      doctorFlight = undefined
      scheduleDoctor(generation === doctorGeneration ? retryAfter : 0)
    })
    doctorFlight = { cancelled, done }
    return done
  }
  scheduleDoctor(doctorDelay(initial.observedAt))
  return { ready, exit, refreshDoctor, advanceDoctorGeneration, checkHealth, freeze, takeWorkbenchGrant, releaseDigest: verified.digest,
    installedPacks: Object.keys(verified.index), stop: () => stopping ??= cleanup() }
}
