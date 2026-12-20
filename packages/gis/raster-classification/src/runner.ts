/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import { withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve } from 'node:path'
import type { Config } from './index.ts'
import { parseReceipt, type Receipt, type Request } from './schema.ts'
const ceilings = {
  maxFileBytes: 268435456, maxCells: 262144, maxIntervalCells: Number.MAX_SAFE_INTEGER, memoryBytes: 2147483648,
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
  constructor(_ctx: Context, config: Config, private readonly modulePath: string) {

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
    return await withWorkspace({
      governance: { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: 16 },
      worker: this.modulePath, fields: ['input'],
      target: 'output', stagingBytes: this.options.maxTempBytes, stdoutBytes: 1048576,
    }, {
      request, root: cwd, trustedRoots: this.options.trustedRoots, limits: this.options,
      tempRoot: '/output/.scratch', diskScratchRoot: '/tmp', context,
    }, combined, (text) => {
      const value: unknown = JSON.parse(text)
      if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
        if (!('code' in value) || typeof value.code !== 'string' || !codes.has(value.code) || !('message' in value) || typeof value.message !== 'string') throw failure('CONTRACT', 'Invalid worker refusal')
        throw failure(value.code, value.message)
      }
      return parseReceipt(value, request, this.options)
    })
  }
  /** Stop accepting calls and await worker exit and temporary-file cleanup. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
