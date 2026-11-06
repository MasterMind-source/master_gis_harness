/** Managed worker for approved, immutable GeoPackage attribute queries. @module */
import { createHash } from 'node:crypto'
import { open, mkdtemp, readFile, lstat, realpath, rm, mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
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
    for (const path of [config.python, config.catalog, config.workspaceRoot, config.runtimeRoot, backend]) if (!isAbsolute(path)) throw new Error('CONFIG_INVALID: absolute deployment paths required')
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 30000) throw new Error('CONFIG_INVALID: timeout must be 1..30000 ms')
  }
  /** @param request - fixed query parameters. @param identity - Native Session identity and cancellation. @returns validated result or stable refusal. */
  async query(request: unknown, identity: { sessionId: string; callId: string; cwd: string | undefined; signal: AbortSignal }): Promise<JsonValue> {
    if (this.busy || this.disposed) throw new Error('QUERY_BUSY: query service unavailable')
    this.busy = true
    let jobRoot: string | undefined
    let quiescent = true
    try {
      if (!identity.cwd || !identity.sessionId) throw new Error('WORKSPACE_REQUIRED: authenticated Session workspace required')
      identity.signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
      const workspace = await realpath(identity.cwd), allowed = await realpath(this.config.workspaceRoot)
      if (workspace !== allowed && !workspace.startsWith(allowed + sep)) throw new Error('PATH_DENIED: workspace outside configured root')
      const ws = await lstat(workspace); if (!ws.isDirectory() || ws.isSymbolicLink()) throw new Error('PATH_DENIED: workspace must be a real directory')
      const catalogText = await readFile(this.config.catalog, 'utf8')
      if (Buffer.byteLength(catalogText) > 1048576) throw new Error('DATASET_NOT_APPROVED: catalog size limit')
      const catalog = JSON.parse(catalogText) as Record<string, unknown>
      const root = await realpath(this.config.runtimeRoot)
      jobRoot = await mkdtemp(join(tmpdir(), 'gis-spatial-db-')); await mkdir(join(jobRoot, 'private'), { mode: 0o700 })
      const outputName = (request as { output?: unknown })?.output
      if (typeof outputName !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}\.json$/.test(outputName)) throw new Error('INVALID_ARGUMENT: invalid output name')
      const outputPath = resolve(workspace, outputName)
      if (relative(workspace, outputPath).startsWith('..') || outputPath === workspace) throw new Error('PATH_DENIED: output escapes workspace')
      const catalogSafe = { ...catalog, root }
      const job = JSON.stringify({ catalog: catalogSafe, request, sessionId: identity.sessionId, callId: identity.callId, private: join(jobRoot, 'private') })
      if (Buffer.byteLength(job) > 1048576) throw new Error('INVALID_ARGUMENT: request exceeds limit')
      const signal = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
      const handle = this.ctx.subprocess.spawn({ argv: [this.config.python, '-I', '-B', this.backend], cwd: workspace,
        stdio: { stdin: { data: job }, stdout: { maxBytes: 2097152 }, stderr: { maxBytes: 4096 } }, graceMs: 100, signal,
        env: { HOME: jobRoot, TMPDIR: jobRoot, XDG_CACHE_HOME: jobRoot, CPL_TMPDIR: jobRoot, GDAL_DRIVER_PATH: 'disable', GDAL_SKIP: 'VRT', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_CONFIG_FILE: '/dev/null', GDAL_PAM_ENABLED: 'NO', PROJ_NETWORK: 'OFF', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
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
      if (result.success !== true) throw new Error(`${String(result.code ?? 'QUERY_FAILED')}: query refused`)
      if (result.sessionId !== identity.sessionId || result.callId !== identity.callId || result.tool !== 'gis_spatial_db.query') throw new Error('QUERY_FAILED: worker identity mismatch')
      const basePayload = JSON.stringify(result)
      const artifactHash = createHash('sha256').update(basePayload).digest('hex')
      const artifact = { path: outputName, sha256: artifactHash, sizeBytes: Buffer.byteLength(basePayload), mediaType: 'application/json' }
      const payload = JSON.stringify({ ...result, artifact })
      if (Buffer.byteLength(payload) > 1048576) throw new Error('BUDGET_EXCEEDED: result too large')
      const actual = await open(outputPath, 'wx', 0o600).catch(error => { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('OUTPUT_EXISTS: output is never overwritten'); throw error })
      try { await actual.writeFile(basePayload); await actual.sync() } finally { await actual.close() }
      return { ...result, artifact } as JsonValue
    } finally {
      if (jobRoot && quiescent) await rm(jobRoot, { recursive: true, force: true })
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
