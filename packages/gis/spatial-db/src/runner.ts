/** Managed worker for approved, immutable GeoPackage attribute queries. @module */
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { sandboxArgv } from './sandbox.ts'
import { validateResult, filterHash } from './result.ts'
import { createHash } from 'node:crypto'
import { open, mkdtemp, readFile, lstat, realpath, rm, mkdir } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Config } from './index.ts'

/** Owns at most one query and joins its worker before cleanup. */
export class QueryRunner {
  private busy = false
  private disposed = false
  private active: ReturnType<LocalSubprocessRuntime['spawn']> | undefined
  private readonly lifetime = new AbortController()
  constructor(private readonly ctx: Context, private readonly config: Config, private readonly backend: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new Error('BACKEND_UNAVAILABLE: local managed subprocess provider required')
    for (const path of [config.python, config.bubblewrap, config.catalog, config.workspaceRoot, config.runtimeRoot, backend]) if (!isAbsolute(path)) throw new Error('CONFIG_INVALID: absolute deployment paths required')
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 30000) throw new Error('CONFIG_INVALID: timeout must be 1..30000 ms')
  }
  /** Refuse registration unless the real namespace and installed GDAL can start within limits. */
  async preflight(): Promise<void> {
    const staging = await mkdtemp(join(tmpdir(), 'gis-spatial-db-preflight-'))
    try {
      await mkdir(join(staging, 'input'), { mode: 0o700 })
      const argv = sandboxArgv(this.config, this.backend, join(staging, 'input'), staging); argv.push('--preflight')
      const h = this.ctx.subprocess.spawn({ argv, cwd: '/', stdio: { stdin: { data: '' }, stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, signal: AbortSignal.timeout(this.config.timeoutMs), graceMs: 100 })
      const [done, exited] = await Promise.all([h.done, h.waitForExit()])
      if (!exited || done.exitCode !== 0) throw new Error('BACKEND_UNAVAILABLE: sandbox dependency preflight failed')
      const output = h.collected.stdout?.readFrom(0)
      if (!output || output.lossy || (JSON.parse(output.text) as { ready?: unknown } | null)?.ready !== true) throw new Error('BACKEND_UNAVAILABLE: GDAL preflight failed')
      const measured = JSON.parse(output.text) as { rssKiB: number; addressSpaceBytes: number }
      if (measured.rssKiB > 768 * 1024 || measured.addressSpaceBytes !== 768 * 1024 * 1024) throw new Error('BACKEND_UNAVAILABLE: GDAL exceeds address-space budget')
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
  /**
   * @param request - fixed query parameters.
   * @param identity - Native Session identity and cancellation.
   * @returns validated result or stable refusal.
   */
  async query(request: unknown, identity: {
    sessionId: string
    callId: string
    cwd: string | undefined
    signal: AbortSignal
  }): Promise<JsonValue> {
    if (this.busy || this.disposed) throw new Error('QUERY_BUSY: query service unavailable')
    this.busy = true
    let jobRoot: string | undefined
    let quiescent = true
    const pins: FileHandle[] = []
    try {
      if (!identity.cwd || !identity.sessionId) throw new Error('WORKSPACE_REQUIRED: authenticated Session workspace required')
      identity.signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
      const workspace = resolve(identity.cwd), allowed = await realpath(this.config.workspaceRoot)
      if (workspace !== allowed && !workspace.startsWith(allowed + sep)) throw new Error('PATH_DENIED: workspace outside configured root')
      const ws = await lstat(workspace); if (!ws.isDirectory() || ws.isSymbolicLink()) throw new Error('PATH_DENIED: workspace must be a real directory')
      const workspacePin = await pinDirectory(workspace); pins.push(workspacePin)
      const catalogText = await readFile(this.config.catalog, 'utf8')
      if (Buffer.byteLength(catalogText) > 1048576) throw new Error('DATASET_NOT_APPROVED: catalog size limit')
      const catalog = JSON.parse(catalogText) as Record<string, unknown>
      const rootPin = await pinDirectory(this.config.runtimeRoot); pins.push(rootPin)

      jobRoot = await mkdtemp(join(tmpdir(), 'gis-spatial-db-')); await mkdir(join(jobRoot, 'work/private'), { recursive: true, mode: 0o700 })
      if (!request || typeof request !== 'object') throw new Error('INVALID_ARGUMENT: query object required')
      const q0 = request as Record<string, unknown>
      const sourceEntry = (catalog.datasets as Record<string, Record<string, unknown>> | undefined)?.[String(q0.datasetRef)]
      if (!sourceEntry || !Array.isArray(sourceEntry.sessionIds) || !sourceEntry.sessionIds.includes(identity.sessionId)) throw new Error('AUTHORIZATION_DENIED: dataset unavailable')
      const sourcePath = sourceEntry.path
      if (typeof sourcePath !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*[.]gpkg$/.test(sourcePath)) throw new Error('PATH_DENIED: invalid catalog path')
      const components = sourcePath.split('/'); const filename = components.pop()
      if (!filename) throw new Error('PATH_DENIED: missing filename')
      let parent = rootPin
      for (const part of components) { parent = await open(`/proc/self/fd/${parent.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); pins.push(parent) }
      for (const suffix of ['-wal','-shm','-journal']) {
        try { await lstat(`/proc/self/fd/${parent.fd}/${filename}${suffix}`) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
        throw new Error('QUERY_REJECTED: active database journal')
      }
      const source = await open(`/proc/self/fd/${parent.fd}/${filename}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); pins.push(source)
      const before = await source.stat()
      if (!before.isFile() || before.size < 1 || before.size > 16777216) throw new Error('BUDGET_EXCEEDED: source size')
      const data = Buffer.alloc(before.size); let offset = 0
      while (offset < data.length) { const n = await source.read(data, offset, data.length-offset,
        offset); if (!n.bytesRead) break; offset += n.bytesRead }
      const after = await source.stat()
      if (offset !== data.length || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size || createHash('sha256').update(data).digest('hex') !== sourceEntry.sha256) throw new Error('DATASET_CHANGED: source identity differs')
      await mkdir(join(jobRoot, 'input', ...components), { recursive: true, mode: 0o700 })
      const snapshot = await open(join(jobRoot, 'input', sourcePath), 'wx', 0o400)
      try { await snapshot.writeFile(data) } finally { await snapshot.close() }
      const outputName = q0.output
      if (typeof outputName !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}\.json$/.test(outputName)) throw new Error('INVALID_ARGUMENT: invalid output name')
      const outputPath = `/proc/self/fd/${workspacePin.fd}/${outputName}`
      const catalogSafe = { ...catalog, root: '/input' }
      const job = JSON.stringify({ catalog: catalogSafe, request, sessionId: identity.sessionId, callId: identity.callId, private: '/job/private' })
      if (Buffer.byteLength(job) > 1048576) throw new Error('INVALID_ARGUMENT: request exceeds limit')
      const signal = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
      const handle = this.ctx.subprocess.spawn({ argv: sandboxArgv(this.config, this.backend, join(jobRoot, 'input'), join(jobRoot, 'work')), cwd: '/',
        stdio: { stdin: { data: job }, stdout: { maxBytes: 2097152 }, stderr: { maxBytes: 4096 } }, graceMs: 100, signal,
      })
      this.active = handle
      quiescent = false
      const [direct, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
      if (exited.status !== 'fulfilled' || !exited.value) { this.disposed = true; throw new Error('PROCESS_ALIVE: worker exit not confirmed; do not retry') }
      this.active = undefined
      quiescent = true
      if (direct.status !== 'fulfilled' || signal.aborted || direct.value.exitCode !== 0) throw new Error(signal.aborted ? 'CANCELLED: worker terminated' : 'QUERY_FAILED: worker failed')
      const stdout = handle.collected.stdout?.readFrom(0)
      if (!stdout || stdout.lossy) throw new Error('QUERY_FAILED: worker output incomplete')
      const result = JSON.parse(stdout.text) as Record<string, unknown>
      if (result.success !== true) throw new Error(`${typeof result.code === 'string' ? result.code : 'QUERY_FAILED'}: query refused`)
      if (result.sessionId !== identity.sessionId || result.callId !== identity.callId || result.tool !== 'gis_spatial_db.query') throw new Error('QUERY_FAILED: worker identity mismatch')
      const basePayload = JSON.stringify(result)
      const artifactHash = createHash('sha256').update(basePayload).digest('hex')
      const artifact = { path: outputName, sha256: artifactHash, sizeBytes: Buffer.byteLength(basePayload), mediaType: 'application/json' }
      const finalSource = await lstat(`/proc/self/fd/${parent.fd}/${filename}`)
      const currentSource = await source.stat()
      if (finalSource.ino !== before.ino || finalSource.dev !== before.dev || finalSource.isSymbolicLink() || currentSource.size !== before.size || currentSource.mtimeMs !== before.mtimeMs || currentSource.ctimeMs !== before.ctimeMs) throw new Error('DATASET_CHANGED: source changed during query')
      for (const suffix of ['-wal','-shm','-journal']) {
        try { await lstat(`/proc/self/fd/${parent.fd}/${filename}${suffix}`) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
        throw new Error('QUERY_REJECTED: active database journal')
      }
      const q = request as Record<string, unknown>
      const entry = sourceEntry
      const layers = entry.layers as Record<string, { columns: Record<string, unknown> }>
      const layer = layers[String(q.layerRef)]
      if (!layer) throw new Error('DATASET_NOT_APPROVED: layer unavailable')
      const validated = validateResult({ ...result, artifact }, { sessionId: identity.sessionId, callId: identity.callId, request: q, entry, types: layer.columns, backendHash: createHash('sha256').update(await readFile(this.backend)).digest('hex'), filterDigest: filterHash(q.filters), artifactHash, artifactBytes: Buffer.byteLength(basePayload) })
      identity.signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
      const payload = JSON.stringify(validated)
      if (Buffer.byteLength(payload) > 1048576) throw new Error('BUDGET_EXCEEDED: result too large')
      const actual = await open(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('OUTPUT_EXISTS: output is never overwritten'); throw error })
      try { await actual.writeFile(basePayload); await actual.sync() } catch (error) { await rm(outputPath,
        { force: true }); throw error } finally { await actual.close() }
      return validated
    } finally {
      if (jobRoot && quiescent) await rm(jobRoot, { recursive: true, force: true })
      for (const pin of pins) await pin.close()
      this.busy = false
    }
  }
  /** Stop active work and join its managed process before provider disposal. */
  async dispose(): Promise<void> {
    this.disposed = true; this.lifetime.abort()
    const active = this.active
    if (active) { active.terminate(); await Promise.allSettled([active.done, active.waitForExit()]) }
  }
}

/** Pin every directory component without following symlinks; caller owns the returned descriptor. */
async function pinDirectory(path: string): Promise<FileHandle> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('PATH_DENIED: canonical absolute directory required')
  let fd = await open('/', constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    for (const part of path.split('/').filter(Boolean)) {
      const next = await open(`/proc/self/fd/${fd.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      await fd.close(); fd = next
    }
    return fd
  } catch (error) { await fd.close(); throw error }
}
