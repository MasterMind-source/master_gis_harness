/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, unlink, rmdir, readdir, link } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { outputSchema } from './schema.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class GeometryError extends GisHarnessError {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(code: string, message: string) { super(`[${code}] ${message}`, code) }
}
function fail(code: string, message: string): never { throw new GeometryError(code, message) }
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
  /** Maximum vertices allowed by the deployment. */
  maxVertices: number
  /** Maximum total vertices allowed by the deployment. */
  maxTotalVertices: number
  /** Maximum memory bytes allowed by the deployment. */
  maxMemoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }
function errorText(error: unknown): string { return error instanceof GeometryError ? error.message : 'Local operation failed; inspect approved runtime and filesystem permissions' }

/** One active call per tool per instance; teardown aborts and joins the complete operation. */
export class GeometryEngine {
  private readonly operations = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private disposed = false
  /** @param subprocess - Host local native provider. @param config - validated deployment choices. */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) fail('CONFIG', 'timeoutMs must be 1..300000')
    if (config.maxMemoryBytes < 1610612736) fail('CONFIG', 'QGIS requires at least 1536 MiB virtual-address budget')
    if (process.platform !== 'linux') fail('NOT_READY', 'Only Linux pinned directory semantics are verified')
    for (const key of ['maxFileBytes', 'maxOutputBytes', 'maxFeatures', 'maxFields', 'maxVertices', 'maxTotalVertices', 'maxMemoryBytes'] as const) if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > (key === 'maxFields' ? 128 : key === 'maxFeatures' ? 1000 : key === 'maxVertices' ? 100000 : key === 'maxTotalVertices' ? 200000 : key === 'maxMemoryBytes' ? 2147483648 : 64 * 1024 * 1024)) fail('CONFIG', 'Positive budgets within package ceilings required')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const operation of this.operations.values()) operation.controller.abort(new GeometryError('CANCELLED', 'Geometry plugin stopped'))
    await Promise.all([...this.operations.values()].map(operation => operation.done))
  }
  private async execute<T>(tool: string, exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Geometry plugin stopped')
    if (this.operations.has(tool)) fail('BUSY', 'Another call to this geometry tool is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operations.set(tool, { controller, done })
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
      if (error instanceof GeometryError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof GeometryError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new output; destination was created by another writer')
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE'].includes(code ?? '')) fail('PATH', 'Session path is missing, changed or inaccessible; verify input and existing parent directories')
      fail('NOT_READY', 'Local operation failed; verify approved runtime and filesystem permissions')
    } finally { this.operations.delete(tool); settle() }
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
  private async snapshot(root: string, value: string, maxBytes: number, allowPublished = false): Promise<{
    bytes: Buffer
    path: string
    identity: { device: number
      inode: number
      byteSize: number
      modifiedMs: number
      changedMs: number
    }
  }> {
    const path = await this.path(root, value)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(path + suffix); fail('INPUT_BUSY', 'Close GeoPackage writers before execution') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    const held = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await held.stat()
      if (before.nlink !== 1 && !allowPublished) fail('PATH', 'Hardlinked inputs are forbidden')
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
      return { bytes, path, identity: {
        device: before.dev, inode: before.ino, byteSize: before.size,
        modifiedMs: before.mtimeMs, changedMs: before.ctimeMs,
      } }
    } finally { await held.close() }
  }
  private async run(request: ObjectValue, cwd: string, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted()
    let child: ReturnType<SubprocessRuntime['spawn']>
    try {
      child = this.subprocess.spawn({ argv: [this.config.python, '-I', '-B', helper], cwd,
        stdio: { stdin: { data: JSON.stringify({
          ...request, maxFields: this.config.maxFields, maxFeatures: this.config.maxFeatures,
          maxVertices: this.config.maxVertices, maxTotalVertices: this.config.maxTotalVertices,
          maxMemoryBytes: this.config.maxMemoryBytes, timeoutMs: this.config.timeoutMs,
        }) },
        stdout: { maxBytes: 786432 }, stderr: { maxBytes: 16384 } },
        graceMs: 200, signal, env: {
          ...(process.env.GIS_TASK_ID === undefined ? {} : { GIS_TASK_ID: process.env.GIS_TASK_ID }),
          ...(process.env.GIS_TASK_RUN_ID === undefined ? {} : { GIS_TASK_RUN_ID: process.env.GIS_TASK_RUN_ID }),
          PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PYTHONNOUSERSITE: '1', QT_QPA_PLATFORM: 'offscreen', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', PROJ_DATA: undefined, PROJ_LIB: undefined, PROJ_AUX_DB: undefined, OGR_SQLITE_LOAD_EXTENSIONS: undefined },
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
   * Process a private snapshot and publish after complete readback.
   * @param args - closed JSON parameters.
   * @param operation - Fixed geometry operation.
   * @param exec - Host-issued Session root, identities and cancellation.
   * @returns native receipt with explicit parameters, versions, execution identity and input/output hashes.
   */
  private async operationCall(args: ObjectValue, exec: ExecutionContext, operation: string): Promise<InferValue<typeof outputSchema>> {
    return this.execute(operation, exec, async (root, signal) => {
      if (typeof args.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(args.layer)) fail('LAYER', 'A simple explicit layer name is required')
      const specific: Record<string, string[]> = { measure: ['measures','measurementMode','unit','includePerFeature'], simplify: ['tolerance','unit','preserveTopology'], repair: ['method','onTypeChange'], buffer: ['distance_m'] }
      const required = ['input','layer','output', ...(specific[operation] ?? [])]
      const allowed = operation === 'buffer' ? [...required, 'segments', 'quad_segs', 'dissolve'] : required
      const tool = operation === 'buffer' ? 'vector.buffer' : 'vector.geometry.' + operation
      if (!required.every(key => key in args) || Object.keys(args).some(key => !allowed.includes(key)) || JSON.stringify(args).length > 16384) fail('SCHEMA', 'Strict bounded tool parameters required')
      if (typeof args.input !== 'string' || typeof args.output !== 'string') fail('PATH', 'Relative input and output required')
      const started = new Date().toISOString(), source = await this.snapshot(root, args.input, this.config.maxFileBytes)
      const outputValue = args.output
      const output = await this.path(root, outputValue, true), cleanupWarnings: string[] = []
      const outputParentIdentity = await lstat(dirname(output))
      const temporary = await mkdtemp(join(root, '.gis-vector-geometry-'))
      let directory: FileHandle | undefined, delivery: FileHandle | undefined, identityChannel: FileHandle | undefined, published = false, publicationHash = ''
      const privateDirectory = await open(temporary, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const privateIdentity = await privateDirectory.stat()
      const pinnedPrivate = `/proc/self/fd/${privateDirectory.fd}`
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
        const input = join(temporary, 'source.gpkg'), result = join(temporary, 'result.gpkg'), copy = join(temporary, 'delivery.gpkg')
        await assertPrivate()
        const sourceCopy = await createOwned('source.gpkg', source.bytes)
        await sourceCopy.chmod(0o400); await sourceCopy.close()
        identityChannel = await createOwned('creation-identity.json', Buffer.alloc(0))
        const request = { ...args, mode: 'process', operation, input, output: result, outputLimit: this.config.maxOutputBytes, identityChannel: `/proc/${process.pid}/fd/${identityChannel.fd}` }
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
        const privateSource = await this.snapshot(root, relative(root, input), this.config.maxFileBytes)
        if (hash(privateSource.bytes) !== hash(source.bytes)) fail('INPUT_CHANGED', 'Private input snapshot changed; no output delivered')
        const qc = childObject(qcFacts, 'qc')
        if (qc.readbackPassed !== true || qc.fieldSchemaMatches !== true || qc.featureCountMatches !== true || (args.dissolve !== true && qc.attributesPreserved !== true) || qc.validGeometry !== true || qc.operationPassed !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        if (facts.success !== true || facts.tool !== tool) fail('QC', 'Invalid geometry result')
        childObject(facts, 'engine'); childObject(facts, 'report'); childObject(facts, 'input'); childObject(facts, 'output')
        const current = await this.snapshot(root, args.input, this.config.maxFileBytes)
        if (hash(current.bytes) !== hash(source.bytes) || JSON.stringify(current.identity) !== JSON.stringify(source.identity)) fail('INPUT_CHANGED', 'Source changed during execution; no output delivered')
        const heldDelivery = await open(copy, constants.O_RDONLY | constants.O_NOFOLLOW)
        delivery = heldDelivery
        const identity = await delivery.stat(), createdDelivery = owned.get('delivery.gpkg')
        if (!createdDelivery || identity.dev !== createdDelivery.dev || identity.ino !== createdDelivery.ino) fail('CLEANUP_OWNERSHIP', 'Delivery replaced after creation; resources preserved')
        const assertDelivery = async (path: string) => {
          const info = await lstat(path), held = await heldDelivery.stat()
          if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino || held.size !== identity.size || held.mtimeMs !== identity.mtimeMs || hash((await this.snapshot(root, relative(root, path), this.config.maxOutputBytes, true)).bytes) !== hash(resultSnapshot.bytes)) fail('OUTPUT_CHANGED', 'QC output changed')
        }
        await this.path(root, outputValue, true)
        directory = await open(dirname(output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        const pinned = `/proc/self/fd/${directory.fd}`
        const outputParent = await directory.stat()
        if (outputParent.dev !== outputParentIdentity.dev || outputParent.ino !== outputParentIdentity.ino || await realpath(pinned) !== dirname(output)) fail('PATH_CHANGED', 'Output parent changed')
        await assertDelivery(copy)
        if (Buffer.byteLength(JSON.stringify({ facts, qc, args, callId: exec.callId, sessionId: exec.sessionId, source: source.identity, output: outputValue })) > 983040) fail('OUTPUT_LIMIT', 'Complete receipt exceeds its bounded JSON budget')
        signal.throwIfAborted()
        await link(copy, join(pinned, basename(output)))
        published = true
        if (await realpath(pinned) !== dirname(output)) fail('PUBLICATION_UNKNOWN', 'Output directory moved during publication; verify destination before retry')
        await assertDelivery(output)
        signal.throwIfAborted()
        const afterPublish = await this.snapshot(root, args.input, this.config.maxFileBytes)
        if (hash(afterPublish.bytes) !== hash(source.bytes) || JSON.stringify(afterPublish.identity) !== JSON.stringify(source.identity)) fail('INPUT_CHANGED', 'Source changed during publication')
        return { success: true, tool, engine: childObject(facts, 'engine'), report: childObject(facts, 'report'), callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          input: { ...childObject(facts, 'input'), path: args.input, layer: args.layer, sha256: hash(source.bytes), identity: source.identity },
          output: { ...childObject(facts, 'output'), path: outputValue, sha256: hash(resultSnapshot.bytes), identity: { device: identity.dev, inode: identity.ino, byteSize: identity.size } },
          parameters: args, qc, plugin: 'gis-vector-geometry', variant: 'qgis-ogr', schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
          execution: { state: 'completed', exitCode: 0, started, completed: new Date().toISOString(),
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null },
        }
      } catch (error) {
        operationError = error
        if (published) throw new GeometryError('PUBLICATION_UNKNOWN', `${errorText(error)}; published output retained at ${outputValue} (sha256 ${publicationHash}); verify ownership and hashes before recovery`)
        throw error
      } finally {
        try {
          await assertPrivate()
          const names = await readdir(pinnedPrivate)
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
          await rmdir(temporary)
        } catch (error) {
          throw new GeometryError(error instanceof GeometryError && error.code === 'CLEANUP_OWNERSHIP' ? error.code : 'CLEANUP_FAILED', `${published ? 'Published output retained at ' + outputValue + ' (sha256 ' + publicationHash + '); verify before recovery; ' : ''}${operationError ? errorText(operationError) + '; ' : ''}cleanup refused or failed: ${errorText(error)}; resources require operator recovery`)
        } finally {
          await directory?.close(); await delivery?.close(); await identityChannel?.close(); await privateDirectory.close()
        }
      }
    })
  }
  /**
   * Process one explicit GeoPackage layer into an independently verified new output.
   * @param operation - Fixed native geometry operation.
   * @param args - Closed JSON parameters.
   * @param exec - Host-issued Session identity and cancellation.
   * @returns Receipt with source/output hashes; throws on refusal or uncertain publication.
   */
  process(operation: 'measure' | 'simplify' | 'repair' | 'buffer', args: Record<string, unknown>, exec: ExecutionContext): Promise<InferValue<typeof outputSchema>> {
    return this.operationCall(object(args), exec, operation)
  }
}
