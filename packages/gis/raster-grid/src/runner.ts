/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { writeFileSync } from 'node:fs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { parseReceipt, type ClipReceipt, type ClipRequest, type Receipt, type Request } from './schema.ts'
interface CallIdentity { sessionId: string; callId: string }
const ceilings = {
  maxFileBytes: 536870912, maxCells: 100000000, memoryBytes: 4294967296,
  timeoutMs: 180000, maxBands: 32, maxTempBytes: 4294967296, warpMemoryBytes: 268435456,
}
const codes = new Set(['WORKSPACE','PATH','OUTSIDE_WORKSPACE','SYMLINK','NOT_FOUND','NOT_FILE','PERMISSION','MISSING_HEADER','HEADER_LIMIT','INVALID_HEADER','UNSUPPORTED_LAYOUT','SIZE_MISMATCH','INVALID_RASTER','INVALID_GEOREFERENCE','INPUT_SIZE','CHANGED','CANCELLED','TIMEOUT','CONTRACT','RESAMPLING','CRS_OR_GRID_UNKNOWN','UNSUPPORTED_GRID','EXPLICIT_MASK_WARP_UNSUPPORTED','NODATA_MISMATCH_UNSUPPORTED','OUTPUT_SIZE','CRS_MISMATCH_UNSUPPORTED','GRID_MISMATCH','NO_OVERLAP','PARTIAL_COVERAGE_UNSUPPORTED','NODATA_REQUIRED','OUTPUT_EXISTS','WARP_FAILED','OUTPUT_GRID_QC','OUTPUT_NODATA_QC','NO_VALID_PIXELS','PUBLICATION_UNKNOWN','RASTER_READ_FAILED','INVALID_POLYGON','INVALID_SENTINEL','CLIP_FAILED'])
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }
/** One serial grid worker instance; disposal aborts and awaits all work it owns. */
export class GridRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt | ClipReceipt> | undefined
  private disposed = false
  private readonly options: Config
  /**
   * @param ctx - existing local provider.
   * @param config - finite deployment settings.
   * @param modulePath - installed backend.
   * @param runtimePath - installed shared raster runtime.
   */
  constructor(private readonly ctx: Context, config: Config, private readonly modulePath: string, private readonly runtimePath: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw failure('CONTRACT', 'Requires native local subprocess provider')
    if (!isAbsolute(config.python) || !isAbsolute(modulePath) || !isAbsolute(runtimePath) || !config.trustedRoots.length || config.trustedRoots.some(root => !isAbsolute(root) || resolve(root) !== root)) throw failure('CONTRACT', 'Configure absolute interpreter and canonical trusted roots')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    if (!Number.isFinite(config.gridTolerancePixels) || config.gridTolerancePixels < 0 || config.gridTolerancePixels > 0.000001) throw failure('CONTRACT', 'gridTolerancePixels must be in [0, 1e-6]')
    if (config.warpMemoryBytes < 1048576 || config.warpMemoryBytes > config.memoryBytes / 4) throw failure('CONTRACT', 'warpMemoryBytes must be at least 1 MiB and at most one quarter of memoryBytes')
    if (config.memoryBytes < 268435456) throw failure('CONTRACT', 'memoryBytes must be at least 256 MiB')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }
  /**
   * @param request - explicit grid operation.
   * @param cwd - authenticated Session directory.
   * @param signal - native call cancellation.
   * @param context - authenticated Session/call identity.
   * @returns receipt after worker exit.
   */
  execute(request: ClipRequest, cwd: string, signal: AbortSignal, context: CallIdentity): Promise<ClipReceipt>
  execute(request: Exclude<Request, ClipRequest>, cwd: string, signal: AbortSignal, context: CallIdentity): Promise<Receipt>
  execute(request: Request, cwd: string, signal: AbortSignal, context: CallIdentity): Promise<Receipt | ClipReceipt> {
    if (this.disposed || this.pending) return Promise.reject(failure('WARP_FAILED', 'GridRunner disposed or busy'))
    const pending = this.run(request, cwd, signal, context)
    this.pending = pending
    void pending.finally(() => {
      if (this.pending === pending) this.pending = undefined
    }).catch(() => { /* Caller owns the original rejection. */ })
    return pending
  }
  private async run(request: Request, cwd: string, signal: AbortSignal, context: CallIdentity): Promise<Receipt | ClipReceipt> {
    if (!isAbsolute(cwd)) throw failure('WORKSPACE', 'Session cwd must be absolute')

    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const combined = AbortSignal.any([signal, this.lifetime.signal, timeout])
    const interrupted = () => failure(signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Operation interrupted; inspect output manifest before retrying')
    if (isAborted(combined)) throw interrupted()
    const temp = await mkdtemp(join(tmpdir(), 'gis-raster-grid-'))
    let quiescent = true
    try {
      const job = join(temp, 'job.json')
      await writeFile(job, JSON.stringify({ request, root: cwd, trustedRoots: this.options.trustedRoots, limits: this.options, tempRoot: temp, context }), { flag: 'wx', mode: 0o600 })
      if (isAborted(combined)) throw interrupted()
      const handle = this.ctx.subprocess.spawn({ argv: [this.options.python, '-I', '-B', this.runtimePath, '--backend', this.modulePath, '--job', job], cwd: temp,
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
        if (exit.status !== 'fulfilled' || !exit.value) { this.disposed = true; throw failure('WARP_FAILED', 'Worker exit unknown; retain private directory for host review') }
        quiescent = true
        if (isAborted(combined)) throw interrupted()
        const stdout = handle.collected.stdout?.readFrom(0)
        if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) throw failure('WARP_FAILED', 'GDAL worker failed or exceeded output budget')
        const value: unknown = JSON.parse(stdout.text)
        if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
          if (!('code' in value) || typeof value.code !== 'string' || !codes.has(value.code) || !('message' in value) || typeof value.message !== 'string') throw failure('CONTRACT', 'Invalid worker refusal')
          throw failure(value.code, value.message)
        }
        return parseReceipt(value, request)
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
