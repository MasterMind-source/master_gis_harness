/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import { ToolLimitError } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { parseDescriptor, type Descriptor } from './schema.ts'
const ceilings = { maxFileBytes: 536870912, maxCells: 100000000, memoryBytes: 4294967296, timeoutMs: 180000 }
const codes = new Set(['WORKSPACE', 'PATH', 'OUTSIDE_WORKSPACE', 'SYMLINK', 'NOT_FOUND', 'NOT_FILE', 'PERMISSION', 'MISSING_HEADER', 'HEADER_LIMIT', 'INVALID_HEADER', 'UNSUPPORTED_LAYOUT', 'SIZE_MISMATCH', 'INVALID_RASTER', 'INVALID_GEOREFERENCE', 'INPUT_SIZE', 'CHANGED', 'CANCELLED', 'TIMEOUT', 'RASTER_READ_FAILED', 'CONTRACT'])
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }

/**
 * @param metrics - Worker cell budget refusal.
 * @param limit - Host-configured cell ceiling.
 * @returns A typed refusal only for consistent, positive counts.
 */
export function cellLimitError(metrics: unknown, limit: number): Error {
  if (!metrics || typeof metrics !== 'object' || !('width' in metrics && 'height' in metrics &&
    'cellCount' in metrics && 'maxCells' in metrics)) return failure('CONTRACT', 'Missing cell counts')
  const { width, height, cellCount, maxCells } = metrics
  if (typeof width !== 'number' || typeof height !== 'number' || typeof cellCount !== 'number' ||
    maxCells !== limit || ![width, height, cellCount].every(n => Number.isSafeInteger(n) && n > 0) ||
    cellCount <= maxCells || cellCount % (width * height) !== 0) return failure('CONTRACT', 'Invalid cell counts')
  return new ToolLimitError('INPUT_SIZE: Raster cell budget exceeded', 'INPUT_SIZE', { width, height, cellCount, maxCells })
}

/** One serial inspector instance; disposal aborts and awaits all work it owns. */
export class Inspector {
  private readonly lifetime = new AbortController()
  private pending: Promise<Descriptor> | undefined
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
    if (config.memoryBytes < 268435456) throw failure('CONTRACT', 'memoryBytes must be at least 256 MiB')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }
  /**
   * @param input - workspace-relative raster.
   * @param cwd - authenticated Session directory.
   * @param signal - native call cancellation.
   * @returns descriptor after quiescence.
   */
  inspect(input: string, cwd: string, signal: AbortSignal): Promise<Descriptor> {
    if (this.disposed || this.pending) return Promise.reject(failure('RASTER_READ_FAILED', 'Inspector disposed or busy'))
    const pending = this.run(input, cwd, signal)
    this.pending = pending
    void pending.finally(() => {
      if (this.pending === pending) this.pending = undefined
    }).catch(() => { /* Caller owns the original rejection. */ })
    return pending
  }
  private async run(input: string, cwd: string, signal: AbortSignal): Promise<Descriptor> {
    if (!isAbsolute(cwd)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    if (!input || input.length > 4096 || /[\\:|\0]/.test(input) || isAbsolute(input) || input.split('/').some(p => !p || p === '.' || p === '..') || !/\.(dat|tiff?)$/i.test(input)) throw failure('PATH', 'Use a relative .dat/.tif/.tiff path without special or dot components')
    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const combined = AbortSignal.any([signal, this.lifetime.signal, timeout])
    const interrupted = () => failure(signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Inspection stopped; no descriptor published')
    if (isAborted(combined)) throw interrupted()
    const temp = await mkdtemp(join(tmpdir(), 'gis-raster-inspect-'))
    let quiescent = true
    try {
      const job = join(temp, 'job.json')
      await writeFile(job, JSON.stringify({ request: { input }, root: cwd, trustedRoots: this.options.trustedRoots, limits: { maxFileBytes: this.options.maxFileBytes, maxCells: this.options.maxCells, memoryBytes: this.options.memoryBytes }, tempRoot: temp }), { flag: 'wx', mode: 0o600 })
      if (isAborted(combined)) throw interrupted()
      const handle = this.ctx.subprocess.spawn({ argv: [this.options.python, '-I', '-B', this.runtimePath, '--backend', this.modulePath, '--job', job], cwd: temp,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1048576 }, stderr: { maxBytes: 16384 } }, graceMs: 100, signal: combined,
        env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_PAM_ENABLED: 'NO', PROJ_NETWORK: 'OFF', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', PYTHONPATH: '', PYTHONNOUSERSITE: '1' },
      })
      quiescent = false
      const stop = () => { handle.terminate() }
      combined.addEventListener('abort', stop, { once: true })
      try {
        if (isAborted(combined)) stop()
        const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
        if (exit.status !== 'fulfilled' || !exit.value) { this.disposed = true; throw failure('RASTER_READ_FAILED', 'Worker exit unknown; retain private directory for host review') }
        quiescent = true
        if (isAborted(combined)) throw interrupted()
        const stdout = handle.collected.stdout?.readFrom(0)
        if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) throw failure('RASTER_READ_FAILED', 'GDAL worker failed or exceeded output budget')
        const value: unknown = JSON.parse(stdout.text)
        if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
          if (!('code' in value) || typeof value.code !== 'string' || !codes.has(value.code) || !('message' in value) || typeof value.message !== 'string') throw failure('CONTRACT', 'Invalid worker refusal')
          if (value.code === 'INPUT_SIZE' && 'metrics' in value) {
            throw cellLimitError(value.metrics, this.options.maxCells)
          }
          throw failure(value.code, value.message)
        }
        return parseDescriptor(value, input)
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
