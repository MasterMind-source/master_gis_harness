/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, unlink, rmdir, readdir, link, mkdir } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class OverlayError extends Error {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
function fail(code: string, message: string): never { throw new OverlayError(code, message) }
/** Explicit deployment paths, all owned by the Host rather than tool JSON. */
export interface EngineConfig {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Maximum features allowed by the deployment. */
  maxFeatures: number
  /** Maximum fields allowed by the deployment. */
  maxFields: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Prefix of the approved QGIS installation. */
  qgisPrefix: string
  /** Required qgis version. */
  qgisVersion: string
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Required geos version. */
  geosVersion: string
  /** Maximum comparisons allowed by the deployment. */
  maxComparisons: number
  /** Absolute area difference allowed by quality checks. */
  qcAbsoluteAreaTolerance: number
  /** Relative area difference allowed by quality checks. */
  qcRelativeAreaTolerance: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !isJsonValue(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }
function errorText(error: unknown): string { return error instanceof OverlayError ? error.message : 'Local operation failed; inspect approved runtime and filesystem permissions' }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class OverlayEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param subprocess - Host local native provider. @param config - validated deployment choices. */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot, config.qgisPrefix]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime, QGIS prefix and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) fail('CONFIG', 'timeoutMs must be 1..300000')
    if (!Number.isSafeInteger(config.maxComparisons) || config.maxComparisons < 1 || config.maxComparisons > 1000000) fail('CONFIG', 'maxComparisons must be 1..1000000')
    for (const value of [config.qcAbsoluteAreaTolerance, config.qcRelativeAreaTolerance]) if (!Number.isFinite(value) || value < 0 || value > 0.000001) fail('CONFIG', 'QC area tolerances must be explicit and between 0 and 1e-6')
    for (const value of [config.qgisVersion, config.gdalVersion, config.geosVersion]) if (typeof value !== 'string' || !value) fail('CONFIG', 'Approved runtime versions required')
    if (process.platform !== 'linux') fail('NOT_READY', 'Only Linux pinned directory semantics are verified')
    for (const key of ['maxFileBytes', 'maxOutputBytes', 'maxFeatures', 'maxFields'] as const) if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > (key === 'maxFields' ? 128 : key === 'maxFeatures' ? 100000 : 64 * 1024 * 1024)) fail('CONFIG', 'Positive budgets within package ceilings required')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new OverlayError('CANCELLED', 'Overlay plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Overlay plugin stopped')
    if (this.operation) fail('BUSY', 'Another vector-overlay operation is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operation = { controller, done }
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, controller.signal, deadline])
    try {
      signal.throwIfAborted()
      if (!exec.workspaceRoot || !exec.sessionId || !exec.callId) fail('WORKSPACE', 'A native Session execution context is required')
      if (exec.sessionId.length > 256 || exec.callId.length > 256) fail('WORKSPACE', 'Native execution identities exceed receipt bounds')
      const workspace = await this.directory(this.config.workspaceRoot)
      const root = await this.directory(exec.workspaceRoot)
      if (!inside(workspace, root)) fail('WORKSPACE', 'Session workspace is outside GIS authorization')
      return await action(root, signal)
    } catch (error) {
      if (error instanceof OverlayError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof OverlayError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new output; destination was created by another writer')
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE'].includes(code ?? '')) fail('PATH', 'Session path is missing, changed or inaccessible; verify input and existing parent directories')
      fail('NOT_READY', 'Local operation failed; verify approved runtime and filesystem permissions')
    } finally { this.operation = undefined; settle() }
  }
  private async directory(path: string): Promise<string> {
    if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) fail('PATH', 'Root must be a canonical absolute directory without symlinks')
    let cursor: string = sep
    for (const part of path.split(sep).filter(Boolean)) {
      cursor = join(cursor, part)
      const info = await lstat(cursor)
      if (!info.isDirectory() || info.isSymbolicLink()) fail('PATH', 'Directory symlinks are forbidden')
    }
    return path
  }
  private async path(root: string, value: string, output = false): Promise<string> {
    if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /[\\:\0|]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..') || !/\.gpkg$/i.test(value)) fail('PATH', 'Use a plain Session-relative .gpkg path without traversal')
    const full = resolve(root, value)
    if (!inside(root, full) || full === root) fail('PATH', 'Path escapes Session workspace')
    let cursor = root
    for (const component of relative(root, full).split(sep)) {
      cursor = join(cursor, component)
      try {
        const info = await lstat(cursor)
        if (info.isSymbolicLink()) fail('PATH', 'Symlink components are forbidden')
        if (cursor === full && output) fail('OUTPUT_EXISTS', 'Choose a new output; existing files are never overwritten')
        if (cursor !== full && !info.isDirectory()) fail('PATH', 'Parent must be a directory')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || cursor !== full || !output) throw error
      }
    }
    await this.directory(dirname(full))
    return full
  }
  private async snapshot(root: string, value: string, maxBytes: number): Promise<{ bytes: Buffer; path: string }> {
    const path = await this.path(root, value)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(path + suffix); fail('INPUT_BUSY', 'Close GeoPackage writers before execution') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    const held = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await held.stat()
      if (!before.isFile() || before.size < 1 || before.size > maxBytes) fail('LIMIT', 'Snapshot must be a nonempty regular file within its configured byte budget')
      if (await realpath(`/proc/self/fd/${held.fd}`) !== path) fail('PATH_CHANGED', 'Input directory changed')
      const bytes = Buffer.alloc(before.size)
      let offset = 0
      while (offset < bytes.length) {
        const part = await held.read(bytes, offset, bytes.length - offset, offset)
        if (!part.bytesRead) fail('INPUT_CHANGED', 'Input shortened during snapshot')
        offset += part.bytesRead
      }
      const after = await held.stat(), named = await lstat(path)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || named.dev !== before.dev || named.ino !== before.ino || await realpath(`/proc/self/fd/${held.fd}`) !== path) fail('INPUT_CHANGED', 'Input changed during snapshot')
      return { bytes, path }
    } finally { await held.close() }
  }
  private async run(request: ObjectValue, cwd: string, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted()
    let child: ReturnType<SubprocessRuntime['spawn']>
    try {
      child = this.subprocess.spawn({ argv: [this.config.python, '-I', '-B', helper], cwd,
        stdio: { stdin: { data: JSON.stringify({ ...request, maxFields: this.config.maxFields,
          maxFeatures: this.config.maxFeatures, maxComparisons: this.config.maxComparisons, qgisPrefix: this.config.qgisPrefix,
          qgisVersion: this.config.qgisVersion, gdalVersion: this.config.gdalVersion, geosVersion: this.config.geosVersion,
          qcAbsoluteAreaTolerance: this.config.qcAbsoluteAreaTolerance, qcRelativeAreaTolerance: this.config.qcRelativeAreaTolerance }) },
        stdout: { maxBytes: 1048576 }, stderr: { maxBytes: 16384 } },
        graceMs: 200, signal, env: { QT_QPA_PLATFORM: 'offscreen', HOME: join(cwd, 'profile'), XDG_CONFIG_HOME: join(cwd, 'profile'), XDG_CACHE_HOME: join(cwd, 'profile'), XDG_DATA_HOME: join(cwd, 'profile'), XDG_RUNTIME_DIR: join(cwd, 'profile'), QGIS_CUSTOM_CONFIG_PATH: join(cwd, 'profile'), QGIS_AUTH_DB_DIR_PATH: join(cwd, 'profile'), QGIS_PLUGINPATH: '', TMPDIR: join(cwd, 'profile'), CPL_TMPDIR: join(cwd, 'profile'), GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', QGIS_OPTIONS_PATH: join(cwd, 'profile'), QGIS_AUTH_DB_URI: undefined, QT_PLUGIN_PATH: undefined, PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PYTHONNOUSERSITE: '1', PROJ_DATA: undefined, PROJ_LIB: undefined, PROJ_AUX_DB: undefined, OGR_SQLITE_LOAD_EXTENSIONS: undefined },
      })
    } catch (error) { fail('NOT_READY', `Configured local backend cannot start: ${errorText(error)}`) }
    try {
      let exit: Awaited<typeof child.done>
      try { exit = await child.done } catch { fail('NOT_READY', 'Configured local backend failed to start or complete; verify approved Python and osgeo installation') }
      if (!await child.waitForExit()) fail('PROCESS_ALIVE', 'Managed process range has not stopped')
      signal.throwIfAborted()
      const out = child.collected.stdout?.readFrom(0), err = child.collected.stderr?.readFrom(0)
      if (!out || out.lossy || err?.lossy) fail('OUTPUT_LIMIT', 'Backend output exceeded its limit')
      let result: ObjectValue
      try { result = object(JSON.parse(out.text)) } catch (error) {
        fail('NOT_READY', `Backend returned no valid JSON; verify Python osgeo and PROJ installation: ${errorText(error)}`)
      }
      if (exit.exitCode !== 0 || result.error) {
        const error = result.error ? object(result.error) : {}
        fail(typeof error.code === 'string' ? error.code : 'NOT_READY', typeof error.message === 'string' ? error.message : 'Configured backend failed; verify osgeo and PROJ')
      }
      return result
    } finally { child.terminate(); await child.waitForExit() }
  }
  /**
   * Run a fixed overlay and publish only after independent full readback.
   * @param operation - Fixed Tool-owned operation.
   * @param args - Closed five-string parameters.
   * @param exec - Host-issued workspace and cancellation.
   * @returns Audited new GeoPackage receipt.
   */
  async overlay(operation: string, args: Record<string, unknown>, exec: ExecutionContext): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      if (!['intersection','union','difference','erase'].includes(operation)) fail('PARAMETER', 'Unsupported operation')
      const required = ['input','layer','overlay','overlayLayer','output']
      if (Object.keys(args).length !== required.length || required.some(key => typeof args[key] !== 'string') || Buffer.byteLength(JSON.stringify(args), 'utf8') > 8192) fail('PARAMETER', 'Exactly five string parameters required')
      for (const key of ['layer','overlayLayer']) if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(String(args[key]))) fail('LAYER', 'Explicit simple layer names required')
      const inputValue = args.input as string, overlayValue = args.overlay as string, outputValue = args.output as string
      const started = new Date().toISOString()
      const source = await this.snapshot(root, inputValue, this.config.maxFileBytes)
      const other = await this.snapshot(root, overlayValue, this.config.maxFileBytes)
      const output = await this.path(root, outputValue, true), cleanupWarnings: string[] = []
      const outputParentIdentity = output ? await lstat(dirname(output)) : undefined
      const temporary = await mkdtemp(join(root, '.gis-vector-overlay-'))
      let directory: FileHandle | undefined, delivery: FileHandle | undefined, identityChannel: FileHandle | undefined, published = false, publicationHash = ''
      const privateDirectory = await open(temporary, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const privateIdentity = await privateDirectory.stat()
      const pinnedPrivate = `/proc/self/fd/${privateDirectory.fd}`
      const profile = join(temporary, 'profile')
      await mkdir(profile, { mode: 0o700 })
      const profileHandle = await open(profile, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const profileIdentity = await profileHandle.stat()
      let runtimeChannel: FileHandle | undefined
      const runtimeOwned = new Map<string, { dev: number; ino: number; directory: boolean }>()
      const owned = new Map<string, { dev: number; ino: number }>()
      let operationError: unknown
      const assertPrivate = async () => {
        let named: Awaited<ReturnType<typeof lstat>>
        try { named = await lstat(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('CLEANUP_OWNERSHIP', 'Temporary directory moved; original resources remain reachable only through the held directory descriptor; operator recovery required')
          throw error }
        const held = await privateDirectory.stat()
        if (!named.isDirectory() || named.isSymbolicLink() || named.dev !== privateIdentity.dev || named.ino !== privateIdentity.ino || held.dev !== privateIdentity.dev || held.ino !== privateIdentity.ino || await realpath(pinnedPrivate) !== temporary) fail('CLEANUP_OWNERSHIP', `Temporary directory moved or replaced; preserved resources at ${relative(root, temporary)}; operator inspection required`)
      }
      const remember = async (name: string, identity: { dev: number; ino: number }) => {
        await assertPrivate()
        const info = await lstat(join(pinnedPrivate, name))
        if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Unexpected or replaced temporary entry ${name}; resources preserved`)
        owned.set(name, identity)
      }
      const createOwned = async (name: string, bytes: Buffer) => {
        await assertPrivate()
        const handle = await open(join(pinnedPrivate, name), 'wx+', 0o600)
        try {
          const identity = await handle.stat()
          await remember(name, identity)
          await handle.writeFile(bytes)
          return handle
        } catch (error) { await handle.close(); throw error }
      }
      try {
        const input = join(temporary, 'source.gpkg'), overlay = join(temporary, 'overlay.gpkg'), result = join(temporary, 'result.gpkg'), copy = join(temporary, 'delivery.gpkg')
        await assertPrivate()
        await (await createOwned('source.gpkg', source.bytes)).close()
        await (await createOwned('overlay.gpkg', other.bytes)).close()
        identityChannel = await createOwned('creation-identity.json', Buffer.alloc(0))
        runtimeChannel = await createOwned('runtime-identities.json', Buffer.alloc(0))
        const request = { ...object(args), operation, mode: 'overlay', input, overlay, output: result, outputLimit: this.config.maxOutputBytes, identityChannel: `/proc/${process.pid}/fd/${identityChannel.fd}`, runtimeChannel: `/proc/${process.pid}/fd/${runtimeChannel.fd}` }
        let facts: ObjectValue
        try { facts = await this.run(request, temporary, signal) } finally {
          await assertPrivate()
          const size = (await identityChannel.stat()).size
          if (size > 0) {
            if (size > 1024) fail('CLEANUP_OWNERSHIP', 'Invalid backend creation identity; resources preserved')
            const bytes = Buffer.alloc(size)
            await identityChannel.read(bytes, 0, size, 0)
            let identity: ObjectValue
            try { identity = object(JSON.parse(bytes.toString('utf8'))) } catch (error) {
              fail('CLEANUP_OWNERSHIP', `Unreadable backend creation identity: ${errorText(error)}; resources preserved`)
            }
            const { dev, ino } = identity
            if (typeof dev !== 'number' || typeof ino !== 'number' || !Number.isSafeInteger(dev) || !Number.isSafeInteger(ino) || dev < 0 || ino <= 0) fail('CLEANUP_OWNERSHIP', 'Invalid backend creation identity; resources preserved')
            await remember('result.gpkg', { dev, ino })
          }
        }
        if (!owned.has('result.gpkg')) fail('CLEANUP_OWNERSHIP', 'Backend supplied no creation identity; resources preserved')
        const resultSnapshot = await this.snapshot(root, relative(root, result), this.config.maxOutputBytes)
        publicationHash = hash(resultSnapshot.bytes)
        if (resultSnapshot.bytes.length > this.config.maxOutputBytes) fail('LIMIT', 'Output byte budget exceeded')
        await (await createOwned('delivery.gpkg', resultSnapshot.bytes)).close()
        const qcFacts = await this.run({ ...request, mode: 'qc', output: copy }, temporary, signal)
        const qc = childObject(qcFacts, 'qc')
        const factsOutput = childObject(facts, 'output'), qcOutput = childObject(qcFacts, 'output')
        const backend = childObject(facts, 'engine'), qcBackend = childObject(qcFacts, 'engine')
        if (facts.success !== true || qcFacts.success !== true || facts.tool !== `vector.overlay.${operation}` || qcFacts.tool !== facts.tool || factsOutput.layer !== 'overlay' || factsOutput.count !== qcOutput.count || qc.featureCount !== factsOutput.count || backend.qgisVersion !== this.config.qgisVersion || backend.gdalVersion !== this.config.gdalVersion || backend.geosVersion !== this.config.geosVersion || JSON.stringify(backend) !== JSON.stringify(qcBackend) || JSON.stringify(facts.inputA) !== JSON.stringify(qcFacts.inputA) || JSON.stringify(facts.inputB) !== JSON.stringify(qcFacts.inputB)) fail('QC_FAILED', 'Backend receipt does not match independent readback')
        if (qc.readbackPassed !== true || qc.attributesPreserved !== true || qc.geometryValid !== true || qc.operationCheck !== true) fail('QC_FAILED', 'Independent OGR overlay readback failed')
        const current = await this.snapshot(root, inputValue, this.config.maxFileBytes), currentOther = await this.snapshot(root,
          overlayValue, this.config.maxFileBytes)
        if (hash(current.bytes) !== hash(source.bytes) || hash(currentOther.bytes) !== hash(other.bytes)) fail('INPUT_CHANGED', 'Source changed during execution; no output delivered')
        const heldDelivery = await open(copy, constants.O_RDONLY | constants.O_NOFOLLOW)
        delivery = heldDelivery
        const identity = await delivery.stat(), createdDelivery = owned.get('delivery.gpkg')
        if (!createdDelivery || identity.dev !== createdDelivery.dev || identity.ino !== createdDelivery.ino) fail('CLEANUP_OWNERSHIP', 'Delivery replaced after creation; resources preserved')
        const assertDelivery = async (path: string) => {
          const info = await lstat(path), held = await heldDelivery.stat()
          if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino || held.size !== identity.size || held.mtimeMs !== identity.mtimeMs || hash((await this.snapshot(root, relative(root, path), this.config.maxOutputBytes)).bytes) !== hash(resultSnapshot.bytes)) fail('OUTPUT_CHANGED', 'QC output changed')
        }
        await this.path(root, outputValue, true)
        directory = await open(dirname(output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        const pinned = `/proc/self/fd/${directory.fd}`
        const outputParent = await directory.stat()
        if (!outputParentIdentity || outputParent.dev !== outputParentIdentity.dev || outputParent.ino !== outputParentIdentity.ino || await realpath(pinned) !== dirname(output)) fail('PATH_CHANGED', 'Output parent changed')
        await assertDelivery(copy)
        signal.throwIfAborted()
        await link(copy, join(pinned, basename(output)))
        published = true
        if (await realpath(pinned) !== dirname(output)) fail('PUBLICATION_UNKNOWN', 'Output directory moved during publication; verify destination before retry')
        await assertDelivery(output)
        signal.throwIfAborted()
        const afterPublish = await this.snapshot(root, inputValue, this.config.maxFileBytes),
          otherAfter = await this.snapshot(root, overlayValue, this.config.maxFileBytes)
        if (hash(afterPublish.bytes) !== hash(source.bytes) || hash(otherAfter.bytes) !== hash(other.bytes)) fail('INPUT_CHANGED', 'Source changed during publication')
        const { inputA: _a, inputB: _b, ...receipt } = facts
        return { ...receipt, plugin: 'gis-vector-overlay', variant: 'qgis', callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          inputs: [{ path: inputValue, layer: args.layer as string, sha256: hash(source.bytes), ...childObject(facts, 'inputA') }, { path: overlayValue, layer: args.overlayLayer as string, sha256: hash(other.bytes), ...childObject(facts, 'inputB') }],
          output: { ...childObject(facts, 'output'), path: outputValue, sha256: hash(resultSnapshot.bytes) },
          parameters: object(args), qc: { ...qc, inputHashesUnchanged: true }, schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
          execution: { state: 'completed', exitCode: 0, childExitConfirmed: true, started, completed: new Date().toISOString(),
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null },
        }
      } catch (error) {
        operationError = error
        if (published) throw new OverlayError('PUBLICATION_UNKNOWN', `${errorText(error)}; published output retained at ${outputValue} (sha256 ${publicationHash}); verify ownership and hashes before recovery`)
        throw error
      } finally {
        try {
          await assertPrivate()
          const profileNamed = await lstat(profile)
          if (!profileNamed.isDirectory() || profileNamed.isSymbolicLink() || profileNamed.dev !== profileIdentity.dev || profileNamed.ino !== profileIdentity.ino || await realpath(`/proc/self/fd/${profileHandle.fd}`) !== profile) fail('CLEANUP_OWNERSHIP', 'Private QGIS profile replaced; preserve for inspection')
          if (runtimeChannel) {
            const size = (await runtimeChannel.stat()).size
            if (size > 65536) fail('CLEANUP_OWNERSHIP', 'QGIS runtime identity list exceeded its bound')
            if (size > 0) {
              const bytes = Buffer.alloc(size)
              await runtimeChannel.read(bytes, 0, size, 0)
              const manifest: unknown = JSON.parse(bytes.toString('utf8'))
              if (!Array.isArray(manifest) || manifest.length > 128) fail('CLEANUP_OWNERSHIP', 'Invalid runtime identity list')
              for (const entry of manifest) {
                const item = object(entry)
                if (typeof item.path !== 'string' || !item.path || isAbsolute(item.path) || item.path.split('/').some(x => !x || x === '.' || x === '..') || typeof item.dev !== 'number' || typeof item.ino !== 'number' || typeof item.directory !== 'boolean') fail('CLEANUP_OWNERSHIP', 'Invalid runtime path identity')
                runtimeOwned.set(item.path, { dev: item.dev, ino: item.ino, directory: item.directory })
              }
            }
          }
          const walk = async (path: string, prefix = ''): Promise<string[]> => {
            const found: string[] = []
            for (const name of await readdir(path)) {
              const relativeName = prefix + name, full = join(path, name), info = await lstat(full),
                expected = runtimeOwned.get(relativeName)
              if (!expected || info.isSymbolicLink() || info.dev !== expected.dev || info.ino !== expected.ino || info.isDirectory() !== expected.directory || !info.isFile() && !info.isDirectory()) fail('CLEANUP_OWNERSHIP', `Unknown or replaced runtime entry ${relativeName}; preserve for inspection`)
              if (info.isDirectory()) found.push(...await walk(full, relativeName + '/'))
              found.push(relativeName)
            }
            return found
          }
          const runtimeEntries = await walk(profile)
          const names = (await readdir(pinnedPrivate)).filter(name => name !== 'profile')
          for (const name of names) {
            const info = await lstat(join(pinnedPrivate, name)), identity = owned.get(name)
            if (!identity || !info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Unknown or replaced temporary entry ${name}; preserved ${relative(root, temporary)}; operator inspection required`)
          }
          for (const name of names) {
            await assertPrivate()
            const info = await lstat(join(pinnedPrivate, name)), identity = owned.get(name)
            if (!identity || !info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Temporary entry changed: ${name}; resources preserved`)
            await unlink(join(pinnedPrivate, name))
          }
          await assertPrivate()
          for (const name of runtimeEntries) {
            await assertPrivate()
            if (await realpath(`/proc/self/fd/${profileHandle.fd}`) !== profile) fail('CLEANUP_OWNERSHIP', 'QGIS profile moved during cleanup')
            const path = join(profile, name), info = await lstat(path), expected = runtimeOwned.get(name)
            if (!expected || info.isSymbolicLink() || info.dev !== expected.dev || info.ino !== expected.ino) fail('CLEANUP_OWNERSHIP', 'Runtime entry replaced during cleanup')
            if (expected.directory) await rmdir(path); else await unlink(path)
          }
          await rmdir(profile)
          await rmdir(temporary)
        } catch (error) {
          throw new OverlayError(error instanceof OverlayError ? error.code : 'CLEANUP_FAILED', `${operationError ? errorText(operationError) + '; ' : ''}cleanup refused or failed: ${errorText(error)}; resources require operator recovery`)
        } finally {
          await directory?.close()
          await delivery?.close()
          await identityChannel?.close()
          await runtimeChannel?.close()
          await profileHandle.close()
          await privateDirectory.close()
        }
      }
    })
  }
}
