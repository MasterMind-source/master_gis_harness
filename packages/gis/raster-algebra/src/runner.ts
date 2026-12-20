/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import { withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve } from 'node:path'
import type { Config } from './index.ts'
import { rasterPath, type decodedSourcesSpec } from './decoded-source.ts'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { parseReceipt, type Receipt, type Request, type WorkerRequest } from './schema.ts'
const ceilings = { maxFileBytes: 536870912, maxCells: 100000000, memoryBytes: 4294967296, timeoutMs: 180000, maxTempBytes: 4294967296 }
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }
/** One serial algebra worker instance; disposal aborts and awaits all work it owns. */
export class AlgebraRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private disposed = false
  private readonly options: Config
  /**
   * @param ctx - existing local provider.
   * @param config - finite deployment settings.
   * @param modulePath - installed backend.
   * @param runtimePath - installed shared raster runtime.
   */
  constructor(
    _ctx: Context,
    config: Config,
    private readonly modulePath: string,
    private readonly runtimePath: string,
  ) {

    if (!isAbsolute(config.python) || !isAbsolute(modulePath) || !isAbsolute(runtimePath)
      || !config.trustedRoots.length || config.trustedRoots.some(root => !isAbsolute(root) || resolve(root) !== root)) {
      throw failure('CONTRACT', 'Configure absolute interpreter and canonical trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > ceilings[key]) {
        throw failure('CONTRACT', `Invalid host budget ${key}`)
      }
    }
    if (config.memoryBytes < 1073741824) throw failure('CONTRACT', 'Cold GDAL worker requires at least 1 GiB memoryBytes')
    if (config.stagingBytes != null && (!Number.isSafeInteger(config.stagingBytes) || config.stagingBytes < 1)) {
      throw failure('CONTRACT', 'stagingBytes must be a positive integer')
    }
    const memoryBytes = config.memoryTierGiB == null
      ? config.memoryBytes : Math.min(config.memoryBytes, config.memoryTierGiB * 2 ** 30)
    this.options = {
      python: config.python, trustedRoots: [...config.trustedRoots], timeoutMs: config.timeoutMs,
      maxFileBytes: config.maxFileBytes, maxCells: config.maxCells, memoryBytes,
      maxTempBytes: config.maxTempBytes,
      ...(config.memoryTierGiB !== undefined && { memoryTierGiB: config.memoryTierGiB }),
      ...(config.stagingBytes !== undefined && { stagingBytes: config.stagingBytes }),
    }
  }
  /**
   * @param request - finite raster operation.
   * @param cwd - authenticated Session directory.
   * @param signal - native call cancellation.
   * @param context - authenticated Session/call identity.
   * @returns receipt after worker exit.
   */
  execute(request: Request, cwd: string, signal: AbortSignal, context: { sessionId: string; callId: string }): Promise<Receipt> {
    if (this.disposed || this.pending) return Promise.reject(failure('BACKEND_ERROR', 'AlgebraRunner disposed or busy'))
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
    const interrupted = () => failure(
      signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
      'Operation interrupted; inspect output manifest before retrying',
    )
    if (isAborted(combined)) throw interrupted()
    const decodedSources: InferValue<typeof decodedSourcesSpec> = []
    const resolve = <T extends { path: Parameters<typeof rasterPath>[0] }>(input: T) =>
      ({ ...input, path: rasterPath(input.path, decodedSources) })
    const normalized: WorkerRequest = request.tool === 'raster.algebra'
      ? { ...request, inputs: request.inputs.map(resolve), explicitMask: request.explicitMask && resolve(request.explicitMask) }
      : { ...request, input: resolve(request.input), mask: resolve(request.mask) }
    const temp = '/output/.scratch'
    return await withWorkspace({
      ...(this.options.memoryTierGiB != null && { memoryTierGiB: this.options.memoryTierGiB }),
      ...(this.options.stagingBytes != null && { stagingBytes: this.options.stagingBytes }),
      governance: { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: 16 },
      worker: this.modulePath, fields: ['inputs','explicitMask','input','mask'],
      target: 'output', stdoutBytes: 1048576, runtime: this.runtimePath, directory: true,
    }, {
      request: normalized, decodedSources, root: cwd, trustedRoots: this.options.trustedRoots,
      limits: this.options, tempRoot: temp, context,
    }, combined, (text) => {
      const value: unknown = JSON.parse(text)
      if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
        if (!('code' in value) || typeof value.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value.code)
          || !('message' in value) || typeof value.message !== 'string') {
          throw failure('CONTRACT', 'Invalid worker refusal')
        }
        throw failure(value.code, value.message)
      }
      const receipt = parseReceipt(value, normalized)
      if (JSON.stringify(receipt.decodedSources ?? []) !== JSON.stringify(decodedSources)) {
        throw failure('CONTRACT', 'Decoded source evidence differs from the request')
      }
      return receipt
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
