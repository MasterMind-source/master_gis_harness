/** Bounded read-only diagnostics, private snapshots and joined process cleanup. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { lstat, mkdtemp, open, realpath, unlink, rmdir, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class TopologyError extends Error {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
function fail(code: string, message: string): never { throw new TopologyError(code, message) }
/** Upper bounds shared by the deployment schema and direct engine construction. */
export const caps = Object.freeze({
  maxFileBytes: 128 << 20,
  maxOutputBytes: 128 << 20,
  maxFeatures: 100_000,
  maxPairs: 1_000_000,
  maxVertices: 1_000_000,
  maxIssues: 1_000,
})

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
  /** Maximum pairs allowed by the deployment. */
  maxPairs: number
  /** Maximum vertices allowed by the deployment. */
  maxVertices: number
  /** Maximum issues allowed by the deployment. */
  maxIssues: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
/** @param value - Untrusted process-boundary JSON value. @returns A record or a structured backend failure. */
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('BACKEND_FAILED', 'Expected a JSON object')
  return value as ObjectValue
}
/** @param root - Authorized directory. @param path - Candidate absolute path. @returns Whether path remains below root. */
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }
/** @param error - Local operation failure. @returns A path-free diagnostic. */
function errorText(error: unknown): string { return error instanceof TopologyError ? error.message : 'Local operation failed; inspect approved runtime and filesystem permissions' }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class TopologyEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param subprocess - Host local native provider. @param config - validated deployment choices. */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) fail('CONFIG', 'timeoutMs must be 1..300000')
    if (process.platform !== 'linux') fail('NOT_READY', 'Only Linux pinned directory semantics are verified')
    for (const key of Object.keys(caps) as (keyof typeof caps)[]) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > caps[key]) {
        fail('CONFIG', 'Positive budgets within package ceilings required')
      }
    }
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new TopologyError('CANCELLED', 'Topology plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Topology plugin stopped')
    if (this.operation) fail('BUSY', 'Another vector-topology operation is active')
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
      if (error instanceof TopologyError && ['CLEANUP_OWNERSHIP', 'PROCESS_ALIVE'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof TopologyError) throw error
      const code = (error as NodeJS.ErrnoException).code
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
  private async path(root: string, value: string): Promise<string> {
    if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /[\\:\0|?*#]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..') || !/\.gpkg$/i.test(value)) fail('PATH', 'Use a plain Session-relative .gpkg path without traversal or URI syntax')
    const full = resolve(root, value)
    if (!inside(root, full) || full === root) fail('PATH', 'Path escapes Session workspace')
    let cursor = root
    for (const component of relative(root, full).split(sep)) {
      cursor = join(cursor, component)
      const info = await lstat(cursor)
      if (info.isSymbolicLink()) fail('PATH', 'Symlink components are forbidden')
      if (cursor !== full && !info.isDirectory()) fail('PATH', 'Parent must be a directory')
    }
    await this.directory(dirname(full))
    return full
  }
  private async snapshot(root: string, value: string, maxBytes: number, signal: AbortSignal, file?: FileHandle) {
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
      const bytes = Buffer.alloc(65536), digest = createHash('sha256')
      let offset = 0
      while (offset < before.size) {
        signal.throwIfAborted()
        const { bytesRead } = await held.read(bytes, 0, Math.min(bytes.length, before.size - offset), offset)
        if (!bytesRead) fail('INPUT_CHANGED', 'Input shortened during snapshot')
        const chunk = bytes.subarray(0, bytesRead)
        digest.update(chunk)
        if (file) await file.writeFile(chunk)
        offset += bytesRead
      }
      const after = await held.stat(), named = await lstat(path)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || named.dev !== before.dev || named.ino !== before.ino || await realpath(`/proc/self/fd/${held.fd}`) !== path) fail('INPUT_CHANGED', 'Input changed during snapshot')
      return { size: offset, sha256: digest.digest('hex') }
    } finally { await held.close() }
  }
  private async run(request: ObjectValue, cwd: string, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted()
    let child: ReturnType<SubprocessRuntime['spawn']>
    try {
      child = this.subprocess.spawn({ argv: [this.config.python, '-I', '-B', helper], cwd,
        stdio: { stdin: { data: JSON.stringify({ ...request,
          maxFileBytes: this.config.maxFileBytes, maxOutputBytes: this.config.maxOutputBytes,
          maxPairs: this.config.maxPairs, maxFeatures: this.config.maxFeatures, maxVertices: this.config.maxVertices }) },
        stdout: { maxBytes: this.config.maxOutputBytes }, stderr: { maxBytes: 16384 } },
        graceMs: 200, signal, env: { ...Object.fromEntries(Object.keys(process.env).filter(k => /KEY|SECRET|TOKEN|PASSWORD/i.test(k)).map(k => [k, undefined])), QT_QPA_PLATFORM: 'offscreen', PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PYTHONNOUSERSITE: '1', PROJ_DATA: undefined, PROJ_LIB: undefined, PROJ_AUX_DB: undefined, OGR_SQLITE_LOAD_EXTENSIONS: undefined },
      })
    } catch { fail('BACKEND_UNAVAILABLE', 'Configured local Python backend cannot start') }
    try {
      let exit: Awaited<typeof child.done>
      try { exit = await child.done } catch { fail('BACKEND_UNAVAILABLE', 'Configured Python/QGIS/GDAL backend failed to start or complete') }

      signal.throwIfAborted()
      const out = child.collected.stdout?.readFrom(0), err = child.collected.stderr?.readFrom(0)
      if (!out || out.lossy || err?.lossy) fail('OUTPUT_LIMIT', 'Backend output exceeded its limit')
      let result: ObjectValue
      try { result = object(JSON.parse(out.text)) } catch (_error) {
        fail('BACKEND_UNAVAILABLE', 'Backend returned no JSON; verify Python/QGIS/GDAL runtime')
      }
      if (exit.exitCode !== 0 || result.error) {
        const error = result.error ? object(result.error) : {}
        fail(typeof error.code === 'string' ? error.code : 'BACKEND_UNAVAILABLE', typeof error.message === 'string' ? error.message : 'Configured QGIS/GDAL backend failed')
      }
      return result
    } finally {
      try {
        child.terminate()
        if (!await child.waitForExit()) fail('PROCESS_ALIVE', 'Backend exit unconfirmed; recovery required')
      } catch { fail('PROCESS_ALIVE', 'Backend exit unconfirmed; private snapshots retained for operator recovery') }
    }
  }
  /**
   * Diagnose complete private snapshots under fixed topology-v1 rules.
   * @param args - Closed model JSON; domain is required for coverage rules.
   * @param exec - Trusted Session authorization and cancellation.
   * @returns Complete/truncated/incomplete report; errors never return a pass.
   */
  validate(args: Record<string, unknown>, exec: ExecutionContext): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      const allowed = ['input', 'layer', 'domain', 'rules', 'ruleSetVersion', 'maxIssues']
      if (Object.keys(args).some(k => !allowed.includes(k)) || !['input','layer','rules','ruleSetVersion','maxIssues'].every(k => k in args) || JSON.stringify(args).length > 8192) fail('PARAMETER', 'Closed bounded topology parameters required')
      if (args.ruleSetVersion !== 'topology-v1' || !Array.isArray(args.rules) || args.rules.length < 1 || args.rules.length > 4 || new Set(args.rules).size !== args.rules.length || args.rules.some(x => !['geometry_validity','self_intersection','must_not_overlap','must_not_have_gaps'].includes(String(x)))) fail('RULESET', 'Select unique reviewed topology-v1 rules')
      if (!Number.isInteger(args.maxIssues) || typeof args.maxIssues !== 'number' || args.maxIssues < 1 || args.maxIssues > this.config.maxIssues) fail('LIMIT', 'maxIssues exceeds deployment cap')
      if (typeof args.input !== 'string' || typeof args.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(args.layer)) fail('PARAMETER', 'Explicit source path and layer required')
      const cross = args.rules.some(x => x === 'must_not_overlap' || x === 'must_not_have_gaps')
      if (cross && args.domain === undefined) fail('DOMAIN_REQUIRED', 'Coverage rules require an explicit valid projected polygon domain')
      let domain: { input: string; layer: string } | undefined
      if (args.domain !== undefined) {
        const supplied = object(args.domain)
        if (Object.keys(supplied).length !== 2 || typeof supplied.input !== 'string' || typeof supplied.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(supplied.layer)) fail('PARAMETER', 'Domain requires only explicit input and layer')
        domain = { input: supplied.input, layer: supplied.layer }
      }
      const started = new Date().toISOString()
      signal.throwIfAborted()
      const temporary = await mkdtemp(join(root, '.gis-vector-topology-'))
      const held = await open(temporary, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const identity = await held.stat(), pinned = `/proc/self/fd/${held.fd}`
      const owned = new Map<string, { dev: number; ino: number }>()
      const assertOwned = async () => {
        const named = await lstat(temporary)
        if (!named.isDirectory() || named.isSymbolicLink() || named.dev !== identity.dev || named.ino !== identity.ino || await realpath(pinned) !== temporary) fail('CLEANUP_OWNERSHIP', 'Private directory changed; operator recovery required')
      }
      const copy = async (name: string, path: string, maxBytes: number) => {
        await assertOwned()
        const file = await open(join(pinned, name), 'wx', 0o600)
        try { owned.set(name, await file.stat())
          return await this.snapshot(root, path, maxBytes, signal, file) } finally { await file.close() }
      }
      let processUncertain = false
      try {
        const source = await copy('source.gpkg', args.input, this.config.maxFileBytes)
        const coverage = domain ? await copy('domain.gpkg', domain.input, this.config.maxFileBytes - source.size) : undefined
        const facts = await this.run(object({ ...args, input: join(temporary, 'source.gpkg'), ...(domain ? { domain: { input: join(temporary, 'domain.gpkg'), layer: domain.layer } } : {}) }), temporary, signal)
        if (facts.success !== true || facts.tool !== 'vector.topology.validate' || typeof facts.validationStatus !== 'string' || !['passed','failed','incomplete'].includes(facts.validationStatus)) fail('QC_FAILED', 'Malformed backend report')
        const current = await this.snapshot(root, args.input, this.config.maxFileBytes, signal)
        const domainAfter = domain ? await this.snapshot(root, domain.input, this.config.maxFileBytes - current.size, signal) : undefined
        if (current.sha256 !== source.sha256 || coverage && domainAfter && coverage.sha256 !== domainAfter.sha256) fail('INPUT_CHANGED', 'Input bytes changed during diagnostics')
        const report = { ...facts, callId: exec.callId, sessionId: exec.sessionId, plugin: 'gis-vector-topology', pluginVersion: '0.2.2-rc.1', variant: 'qgis',
          origins: { taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null },
          timing: { started, completed: new Date().toISOString() }, parameters: object(args),
          sources: {
            input: { path: args.input, layer: args.layer, beforeSha256: source.sha256, afterSha256: current.sha256 },
            domain: coverage && domainAfter && domain
              ? { path: domain.input, layer: domain.layer,
                beforeSha256: coverage.sha256, afterSha256: domainAfter.sha256 }
              : null,
          },
          inputUnchanged: true }
        if (Buffer.byteLength(JSON.stringify(report)) > this.config.maxOutputBytes) fail('OUTPUT_LIMIT', 'Complete report including evidence exceeds byte cap')
        signal.throwIfAborted()
        return report
      } catch (error) {
        processUncertain = error instanceof TopologyError && error.code === 'PROCESS_ALIVE'
        throw error
      } finally {
        try {
          if (processUncertain) fail('PROCESS_ALIVE', 'Backend exit unconfirmed; private snapshots retained for operator recovery')
          await assertOwned()
          const names = await readdir(pinned)
          for (const name of names) {
            const stat = await lstat(join(pinned, name)), expected = owned.get(name)
            if (!expected || !stat.isFile() || stat.isSymbolicLink() || stat.dev !== expected.dev || stat.ino !== expected.ino) fail('CLEANUP_OWNERSHIP', 'Unknown or replaced private entry; resources preserved for recovery')
          }
          for (const name of names) { await assertOwned(); await unlink(join(pinned, name)) }
          await assertOwned(); await rmdir(temporary)
        } catch (error) {
          if (error instanceof TopologyError && error.code === 'PROCESS_ALIVE') throw error
          fail('CLEANUP_OWNERSHIP', `Cleanup failed or refused: ${errorText(error)}; operator recovery required`) }
        finally { await held.close() }
      }
    })
  }
}
