/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { writeFileSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { parseReceipt, type Receipt, type Request } from './schema.ts'
const ceilings = {
  maxFileBytes: 268435456, maxCells: 262144, maxIntervalCells: 8000000, memoryBytes: 2147483648,
  timeoutMs: 180000, maxRegions: 10000, maxTempBytes: 536870912,
}
const codes = new Set(['SCHEMA_INVALID','PATH_DENIED','INPUT_CHANGED','BAND_INVALID','CRS_UNKNOWN','BREAKS_INVALID','CLASS_CODE_INVALID','BACKEND_UNAVAILABLE','RESOURCE_LIMIT','OUTPUT_EXISTS','OUTPUT_QC_FAILED','CANCELLED','TIMEOUT','TERMINATION_UNKNOWN','BACKEND_ERROR','MERGE_UNSUPPORTED','PATH','SYMLINK','WORKSPACE','CHANGED','NOT_FILE','NOT_FOUND','PERMISSION'])
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }
/** One serial classification worker instance; disposal aborts and awaits all work it owns. */
export class ClassificationRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private disposed = false
  private readonly options: Required<Config>
  /** @param ctx - existing local provider. @param config - finite deployment settings. @param modulePath - installed Python resource. */
  constructor(private readonly ctx: Context, config: Config, private readonly modulePath: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw failure('CONTRACT', 'Requires native local subprocess provider')
    if (!isAbsolute(config.python) || !isAbsolute(modulePath) || !config.trustedRoots.length || config.trustedRoots.some(root => !isAbsolute(root) || resolve(root) !== root)) throw failure('CONTRACT', 'Configure absolute interpreter and canonical trusted roots')
    const { maxIntervalCells = config.maxCells } = config
    const budgets = Object.assign({}, config, { maxIntervalCells, trustedRoots: [...config.trustedRoots] })
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) if (!Number.isSafeInteger(budgets[key]) || budgets[key] <= 0 || budgets[key] > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    if (config.memoryBytes < 536870912) throw failure('CONTRACT', 'memoryBytes must be at least 512 MiB')
    this.options = budgets
  }
  /**
   * @param request - explicit grid operation.
   * @param cwd - authenticated Session directory.
   * @param signal - native call cancellation.
   * @param context - authenticated Session/call identity.
   * @returns receipt after worker exit.
   */
  execute(request: Request, cwd: string, signal: AbortSignal, context: { sessionId: string; callId: string }): Promise<Receipt> {
    if (this.disposed || this.pending) return Promise.reject(failure('BACKEND_ERROR', 'ClassificationRunner disposed or busy'))
    const pending = this.run(request, cwd, signal, context)
    this.pending = pending
    void pending.finally(() => {
      if (this.pending === pending) this.pending = undefined
    }).catch(() => { /* Caller owns the original rejection. */ })
    return pending
  }
  private async run(request: Request, cwd: string, signal: AbortSignal, context: { sessionId: string; callId: string }): Promise<Receipt> {
    if (!isAbsolute(cwd)) throw failure('WORKSPACE', 'Session cwd must be absolute')

    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const combined = AbortSignal.any([signal, this.lifetime.signal, timeout])
    const interrupted = () => failure(signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Operation interrupted; inspect output manifest before retrying')
    if (isAborted(combined)) throw interrupted()
    const temp = await mkdtemp(join(tmpdir(), 'gis-raster-classification-'))
    let quiescent = true
    try {
      const job = join(temp, 'job.json')
      await writeFile(job, JSON.stringify({ request, root: cwd, trustedRoots: this.options.trustedRoots, limits: this.options, tempRoot: temp, context }), { flag: 'wx', mode: 0o600 })
      if (isAborted(combined)) throw interrupted()
      const handle = this.ctx.subprocess.spawn({ argv: [this.options.python, '-I', '-B', this.modulePath, '--job', job], cwd: temp,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1048576 }, stderr: { maxBytes: 16384 } }, graceMs: 100, signal: combined,
        env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_PAM_ENABLED: 'NO', PROJ_NETWORK: 'OFF', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', PYTHONPATH: '', PYTHONNOUSERSITE: '1' },
      })
      quiescent = false
      const stop = () => {
        try { writeFileSync(join(temp, 'cancelled'), 'cancelled', { flag: 'wx', mode: 0o600 }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') this.disposed = true
        }
        handle.terminate()
      }
      combined.addEventListener('abort', stop, { once: true })
      try {
        if (isAborted(combined)) stop()
        const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
        if (exit.status !== 'fulfilled' || !exit.value) { this.disposed = true; throw failure('TERMINATION_UNKNOWN', 'Worker exit unknown; retain private directory for host review') }
        quiescent = true
        if (isAborted(combined)) throw interrupted()
        const stdout = handle.collected.stdout?.readFrom(0)
        if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) throw failure('BACKEND_ERROR', 'GDAL worker failed or exceeded output budget')
        const value: unknown = JSON.parse(stdout.text)
        if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
          if (!('code' in value) || typeof value.code !== 'string' || !codes.has(value.code) || !('message' in value) || typeof value.message !== 'string') throw failure('CONTRACT', 'Invalid worker refusal')
          throw failure(value.code, value.message)
        }
        return parseReceipt(value, request, this.options)
      } finally { combined.removeEventListener('abort', stop); if (!quiescent) handle.terminate() }
    } finally { if (quiescent) await rm(temp, { recursive: true, force: true }) }
  }
  /** Stop accepting calls and await worker exit and temporary-file cleanup. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
