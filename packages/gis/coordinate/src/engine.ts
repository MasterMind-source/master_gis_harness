/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, unlink, rmdir, readdir, link } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const LIMIT = 128 * 1024 * 1024
const ceilings = { maxFileBytes: LIMIT, maxFeatures: 100000, maxWkbBytes: 64 * 1024 * 1024 }
const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class CoordinateError extends GisHarnessError {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(code: string, message: string) { super(`[${code}] ${message}`, code) }
}
function fail(code: string, message: string): never { throw new CoordinateError(code, message) }
/** Explicit deployment paths, all owned by the Host rather than tool JSON. */
export interface EngineConfig {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Location of the approved PROJ database. */
  projDatabase: string
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Maximum bytes per input or delivered GeoPackage. */
  maxFileBytes?: number
  /** Maximum feature count accepted for reprojection. */
  maxFeatures?: number
  /** Maximum combined geometry size in well-known binary bytes. */
  maxWkbBytes?: number
}
/** Historical four-string tool input. */
export interface ReprojectRequest { input: string; layer: string; targetCrs: string; output: string }
/** Internal strict point request; no additional public Tool. */
export interface PointRequest { sourceCrs: string; targetCrs: string; axisOrder: string; points: number[][] }
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
export type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
type FileIdentity = { dev: number; ino: number }
function sameFile(actual: FileIdentity, expected: FileIdentity): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino
}
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class CoordinateEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private readonly limits: typeof ceilings
  private disposed = false
  /** @param subprocess - Host local native provider. @param config - validated deployment choices. */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly config: EngineConfig) {
    this.limits = { maxFileBytes: config.maxFileBytes ?? LIMIT,
      maxFeatures: config.maxFeatures ?? ceilings.maxFeatures,
      maxWkbBytes: config.maxWkbBytes ?? ceilings.maxWkbBytes }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = this.limits[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > ceilings[key]) fail('CONFIG', 'Invalid ' + key)
    }
    for (const path of [config.python, config.workspaceRoot, config.projDatabase]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime, database and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 120000) fail('CONFIG', 'timeoutMs must be 1..120000')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new CoordinateError('CANCELLED', 'Coordinate plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Coordinate plugin stopped')
    if (this.operation) fail('BUSY', 'Another coordinate operation is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operation = { controller, done }
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, controller.signal, deadline])
    try {
      signal.throwIfAborted()
      if (!exec.workspaceRoot || !exec.sessionId || !exec.callId) fail('WORKSPACE', 'A native Session execution context is required')
      const workspace = await this.directory(this.config.workspaceRoot)
      const root = await this.directory(exec.workspaceRoot)
      if (!inside(workspace, root)) fail('WORKSPACE', 'Session workspace is outside GIS authorization')
      return await action(root, signal)
    } catch (error) {
      if (error instanceof CoordinateError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (isAborted(signal)) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      throw error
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
  private async snapshot(root: string, value: string, signal: AbortSignal,
    destination?: FileHandle): Promise<{ sha256: string; path: string }> {
    const path = await this.path(root, value)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(path + suffix); fail('INPUT_BUSY', 'Close GeoPackage writers before execution') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    const held = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await held.stat()
      if (!before.isFile() || before.size < 1 || before.size > this.limits.maxFileBytes) {
        fail('INPUT_SIZE', 'Input must be a nonempty regular file within the configured file budget')
      }
      const descriptor = `/proc/self/fd/${held.fd}`
      if (await realpath(descriptor) !== path) fail('PATH_CHANGED', 'Input directory changed')
      const digest = createHash('sha256')
      const data = held.createReadStream({ autoClose: false, end: before.size - 1, signal })
      let remaining = before.size
      for await (const chunk of data) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected a binary stream')

        signal.throwIfAborted()
        digest.update(chunk)
        if (destination) await destination.writeFile(chunk)
        remaining -= chunk.length
      }
      if (remaining !== 0) fail('INPUT_CHANGED', 'Input shortened during snapshot')
      const after = await held.stat()
      if (
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        !sameFile(await lstat(path), before) ||
        await realpath(descriptor) !== path
      ) fail('INPUT_CHANGED', 'Input changed during snapshot')
      return { sha256: digest.digest('hex'), path }
    } finally { await held.close() }
  }
  private async run(request: ObjectValue, cwd: string, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted()
    let child: ReturnType<SubprocessRuntime['spawn']>
    try {
      child = this.subprocess.spawn({ argv: [this.config.python, '-I', '-B', helper], cwd,
        stdio: { stdin: { data: JSON.stringify({ ...request, database: this.config.projDatabase }) },
          stdout: { maxBytes: 1048576 }, stderr: { maxBytes: 16384 } },
        graceMs: 200, signal, env: { PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PYTHONNOUSERSITE: '1', PROJ_DATA: dirname(this.config.projDatabase), PROJ_LIB: undefined, PROJ_AUX_DB: undefined, OGR_SQLITE_LOAD_EXTENSIONS: undefined },
      })
    } catch (error) { fail('NOT_READY', `Configured local backend cannot start: ${errorText(error)}`) }
    try {
      const exit = await child.done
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
   * Reproject a bounded GPKG and publish a new file after complete readback QC.
   * @param args - four historical required strings.
   * @param exec - Host-issued Session root, identities and cancellation.
   * @returns compatible native result with input/output hashes and operation receipt.
   */
  async reproject(args: ReprojectRequest, exec: ExecutionContext): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      if (typeof args.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(args.layer)) fail('LAYER', 'A simple explicit layer name is required')
      if (!['EPSG:4326', 'EPSG:32654', 'EPSG:26918'].includes(args.targetCrs)) fail('CRS', 'Use EPSG:4326, EPSG:32654 or EPSG:26918')
      const started = new Date().toISOString()
      const output = await this.path(root, args.output, true), cleanupWarnings: string[] = []
      const temporary = await mkdtemp(join(root, '.gis-coordinate-'))
      let directory: FileHandle | undefined, delivery: FileHandle | undefined, identityChannel: FileHandle | undefined, published = false
      const privateDirectory = await open(temporary, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const privateIdentity = await privateDirectory.stat()
      const pinnedPrivate = `/proc/self/fd/${privateDirectory.fd}`
      const owned = new Map<string, FileIdentity>()
      let operationError: unknown
      const assertPrivate = async () => {
        let named: Awaited<ReturnType<typeof lstat>>
        try { named = await lstat(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('CLEANUP_OWNERSHIP', 'Temporary directory moved; original resources remain reachable only through the held directory descriptor; operator recovery required')
          throw error }
        const held = await privateDirectory.stat()
        if (!named.isDirectory() || named.isSymbolicLink() || !sameFile(named, privateIdentity) || !sameFile(held, privateIdentity) || await realpath(pinnedPrivate) !== temporary) fail('CLEANUP_OWNERSHIP', `Temporary directory moved or replaced; preserved resources at ${temporary}; operator inspection required`)
      }
      const checkEntry = async (name: string, identity = owned.get(name)) => {
        const info = await lstat(join(pinnedPrivate, name))
        if (!identity || !info.isFile() || info.isSymbolicLink() || !sameFile(info, identity)) {
          fail('CLEANUP_OWNERSHIP', `Unknown or replaced temporary entry ${name}; preserved ${temporary}; operator inspection required`)
        }
      }
      const remember = async (name: string, identity: FileIdentity) => {
        await assertPrivate()
        await checkEntry(name, identity)
        owned.set(name, identity)
      }
      const createOwned = async (name: string) => {
        await assertPrivate()
        const handle = await open(join(pinnedPrivate, name), 'wx+', 0o600)
        try {
          const identity = await handle.stat()
          await remember(name, identity)
          return handle
        } catch (error) { await handle.close(); throw error }
      }
      const copyToPrivate = async (name: string, path: string) => {
        const dest = await createOwned(name)
        try { return await this.snapshot(root, path, signal, dest) } finally { await dest.close() }
      }
      try {
        const input = join(temporary, 'source.gpkg'), result = join(temporary, 'reproject.gpkg'), copy = join(temporary, 'delivery.gpkg')
        await assertPrivate()
        const source = await copyToPrivate('source.gpkg', args.input)
        identityChannel = await createOwned('creation-identity.json')
        const request = { mode: 'vector', limits: this.limits, input, output: result, layer: args.layer, targetCrs: args.targetCrs, identityChannel: `/proc/${process.pid}/fd/${identityChannel.fd}` }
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
            await remember('reproject.gpkg', { dev, ino })
          }
        }
        if (!owned.has('reproject.gpkg')) fail('CLEANUP_OWNERSHIP', 'Backend supplied no creation identity; resources preserved')
        const resultSnapshot = await copyToPrivate('delivery.gpkg', relative(root, result))
        const qcFacts = await this.run({ ...request, mode: 'qc', output: copy }, temporary, signal)
        const qc = childObject(qcFacts, 'qc')
        if (qc.passed !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        const current = await this.snapshot(root, args.input, signal)
        if (current.sha256 !== source.sha256) fail('INPUT_CHANGED', 'Source changed during execution; no output delivered')
        const heldDelivery = await open(copy, constants.O_RDONLY | constants.O_NOFOLLOW)
        delivery = heldDelivery
        const identity = await delivery.stat(), createdDelivery = owned.get('delivery.gpkg')
        if (!createdDelivery || !sameFile(identity, createdDelivery)) fail('CLEANUP_OWNERSHIP', 'Delivery replaced after creation; resources preserved')
        const assertDelivery = async (path: string) => {
          const info = await lstat(path), held = await heldDelivery.stat()
          if (!info.isFile() || info.isSymbolicLink() || !sameFile(info, identity) || held.size !== identity.size || held.mtimeMs !== identity.mtimeMs || (await this.snapshot(root, relative(root, path), signal)).sha256 !== resultSnapshot.sha256) fail('OUTPUT_CHANGED', 'QC output changed')
        }
        await this.path(root, args.output, true)
        directory = await open(dirname(output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        const pinned = `/proc/self/fd/${directory.fd}`
        if (await realpath(pinned) !== dirname(output)) fail('PATH_CHANGED', 'Output parent changed')
        await assertDelivery(copy)
        signal.throwIfAborted()
        await link(copy, join(pinned, basename(output)))
        published = true
        if (await realpath(pinned) !== dirname(output)) fail('PUBLICATION_UNKNOWN', 'Output directory moved during publication; verify destination before retry')
        await assertDelivery(output)
        signal.throwIfAborted()
        return { success: true, tool: 'vector.reproject', callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          input: { path: source.path, layer: args.layer, sha256: source.sha256, ...childObject(facts, 'source') },
          output: { path: output, layer: 'reproject', crs: args.targetCrs, sha256: resultSnapshot.sha256 },
          parameters: { targetCrs: args.targetCrs, coordinateUnit: qc.coordinateUnit ?? null },
          engine: { status: 'ready', backend: 'OGR/OSR', operation: childObject(facts, 'operation'), accuracyMetres: facts.accuracyMetres ?? null, python: this.config.python }, qc,
          plugin: 'gis-coordinate', pluginVersion: '0.2.2-rc.1', variant: 'system-ogr', scientificStatus: 'UNVERIFIED',
          execution: { taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null, started, completed: new Date().toISOString(), exitCode: 0, state: 'completed' },
        }
      } catch (error) {
        operationError = error
        if (published) throw new CoordinateError('PUBLICATION_UNKNOWN', `${errorText(error)}; published output retained at ${output}; verify ownership and hashes before recovery`)
        throw error
      } finally {
        try {
          await assertPrivate()
          const names = await readdir(pinnedPrivate)
          // Check the whole directory before removing anything, then recheck each entry at unlink.
          for (const name of names) await checkEntry(name)
          for (const name of names) {
            await assertPrivate()
            await checkEntry(name)
            await unlink(join(pinnedPrivate, name))
          }
          await assertPrivate()
          await rmdir(temporary)
        } catch (error) {
          throw new CoordinateError(error instanceof CoordinateError && error.code === 'CLEANUP_OWNERSHIP' ? error.code : 'CLEANUP_FAILED', `${operationError ? errorText(operationError) + '; ' : ''}cleanup refused or failed: ${errorText(error)}; resources require operator recovery`)
        } finally {
          await directory?.close(); await delivery?.close(); await identityChannel?.close(); await privateDirectory.close()
        }
      }
    })
  }
  /**
   * Transform 1..1000 strict 2D points without business files or an extra Tool.
   * @param request - exact CRS/axis/points fields; extra fields rejected.
   * @param exec - Host-issued Session authorization and cancellation.
   * @returns all transformed points with operation/database identity, or a failure without partial points.
   */
  async coordinateTransformPoints(request: PointRequest, exec: ExecutionContext): Promise<ObjectValue> {
    try {
      return await this.execute(exec, async (root, signal) => {
        if (!isRequestObject(request) || Object.keys(request).sort().join(',') !== 'axisOrder,points,sourceCrs,targetCrs' || request.axisOrder !== 'traditional_xy' || !Array.isArray(request.points) || request.points.length < 1 || request.points.length > 1000 || request.points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(x => typeof x !== 'number' || !Number.isFinite(x)))) fail('INVALID_ARGUMENT', 'Require exactly sourceCrs,targetCrs,traditional_xy axisOrder and 1..1000 finite 2D points')
        const started = new Date().toISOString()
        const result = await this.run({ ...request, mode: 'points' }, root, signal)
        if (result.ok !== true || !Array.isArray(result.points) || result.points.length !== request.points.length) fail('QC_FAILED', 'Point backend result was incomplete')
        return { ...result, execution: { taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          sessionId: exec.sessionId, callId: exec.callId, started, completed: new Date().toISOString() } }
      })
    } catch (error) {
      const category = error instanceof CoordinateError ? error.code : 'NOT_READY'
      const code = category === 'RANGE' ? 'INVALID_ARGUMENT' : category
      return { ok: false, error: { code, message: errorText(error), retryable: code === 'BUSY' } }
    }
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }

function isRequestObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
