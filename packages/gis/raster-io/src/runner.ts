/** Lifecycle-owned worker execution; completion includes process exit and private directory cleanup. @module */
import { withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { ToolLimitError } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve } from 'node:path'
import type { Config } from './index.ts'
import { rasterPath, type decodedSourcesSpec, type rasterSource } from './decoded-source.ts'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { parseDescriptor, type Descriptor } from './schema.ts'
const ceilings = { maxFileBytes: 536870912, maxCells: 100000000, memoryBytes: 4294967296, timeoutMs: 180000 }
const codes = new Set([
  'WORKSPACE', 'PATH', 'OUTSIDE_WORKSPACE', 'SYMLINK', 'NOT_FOUND', 'NOT_FILE', 'PERMISSION', 'MISSING_HEADER',
  'HEADER_LIMIT', 'INVALID_HEADER', 'UNSUPPORTED_LAYOUT', 'SIZE_MISMATCH', 'INVALID_RASTER', 'INVALID_GEOREFERENCE',
  'INPUT_SIZE', 'DECODED_SOURCE_CHANGED', 'CHANGED', 'CANCELLED', 'TIMEOUT', 'RASTER_READ_FAILED', 'CONTRACT',
])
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
  constructor(_ctx: Context, config: Config, private readonly modulePath: string, private readonly runtimePath: string) {

    if (!isAbsolute(config.python) || !isAbsolute(modulePath) || !isAbsolute(runtimePath)
      || !config.trustedRoots.length || config.trustedRoots.some(root => !isAbsolute(root) || resolve(root) !== root)) {
      throw failure('CONTRACT', 'Configure absolute interpreter and canonical trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      if (!Number.isSafeInteger(config[key]) || config[key] <= 0 || config[key] > ceilings[key]) {
        throw failure('CONTRACT', `Invalid host budget ${key}`)
      }
    }
    if (config.memoryBytes < 268435456) throw failure('CONTRACT', 'memoryBytes must be at least 256 MiB')
    if (config.stagingBytes != null && (!Number.isSafeInteger(config.stagingBytes) || config.stagingBytes < 1)) {
      throw failure('CONTRACT', 'stagingBytes must be a positive integer')
    }
    const memoryBytes = config.memoryTierGiB == null
      ? config.memoryBytes : Math.min(config.memoryBytes, config.memoryTierGiB * 2 ** 30)
    this.options = {
      python: config.python, trustedRoots: [...config.trustedRoots], timeoutMs: config.timeoutMs,
      maxFileBytes: config.maxFileBytes, maxCells: config.maxCells, memoryBytes,
      ...(config.memoryTierGiB !== undefined && { memoryTierGiB: config.memoryTierGiB }),
      ...(config.stagingBytes !== undefined && { stagingBytes: config.stagingBytes }),
    }
  }
  /**
   * @param input - workspace-relative raster.
   * @param cwd - authenticated Session directory.
   * @param signal - native call cancellation.
   * @returns descriptor after quiescence.
   */
  inspect(source: InferValue<typeof rasterSource>, cwd: string, signal: AbortSignal): Promise<Descriptor> {
    if (this.disposed || this.pending) return Promise.reject(failure('RASTER_READ_FAILED', 'Inspector disposed or busy'))
    const pending = this.run(source, cwd, signal)
    this.pending = pending
    void pending.finally(() => {
      if (this.pending === pending) this.pending = undefined
    }).catch(() => { /* Caller owns the original rejection. */ })
    return pending
  }
  private async run(source: InferValue<typeof rasterSource>, cwd: string, signal: AbortSignal): Promise<Descriptor> {
    if (!isAbsolute(cwd)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const decodedSources: InferValue<typeof decodedSourcesSpec> = []
    const input = rasterPath(source, decodedSources)
    if (!input || input.length > 4096 || /[\\:|\0]/.test(input) || isAbsolute(input)
      || input.split('/').some(p => !p || p === '.' || p === '..') || !/\.(dat|tiff?)$/i.test(input)) {
      throw failure('PATH', 'Use a relative .dat/.tif/.tiff path without special or dot components')
    }
    const timeout = AbortSignal.timeout(this.options.timeoutMs)
    const combined = AbortSignal.any([signal, this.lifetime.signal, timeout])
    const interrupted = () => failure(
      signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
      'Inspection stopped; no descriptor published',
    )
    if (isAborted(combined)) throw interrupted()
    const temp = '/output/.scratch'
    return await withWorkspace({
      ...(this.options.memoryTierGiB != null && { memoryTierGiB: this.options.memoryTierGiB }),
      ...(this.options.stagingBytes != null && { stagingBytes: this.options.stagingBytes }),
      governance: { workload: 'standard', cpuThreads: 1 },
      worker: this.modulePath, fields: ['input'],
      target: '', stdoutBytes: 1048576, runtime: this.runtimePath,
    }, {
      request: { input }, decodedSources, root: cwd, trustedRoots: this.options.trustedRoots,
      limits: {
        maxFileBytes: this.options.maxFileBytes, maxCells: this.options.maxCells, memoryBytes: this.options.memoryBytes,
      },
      tempRoot: temp,
    }, combined, (text) => {
      const value: unknown = JSON.parse(text)
      if (value !== null && typeof value === 'object' && 'success' in value && value.success === false) {
        if (!('code' in value) || typeof value.code !== 'string' || !codes.has(value.code)
          || !('message' in value) || typeof value.message !== 'string') {
          throw failure('CONTRACT', 'Invalid worker refusal')
        }
        if (value.code === 'INPUT_SIZE' && 'metrics' in value) {
          throw cellLimitError(value.metrics, this.options.maxCells)
        }
        throw failure(value.code, value.message)
      }
      const descriptor = parseDescriptor(value, input)
      if (JSON.stringify(descriptor.decodedSources ?? []) !== JSON.stringify(decodedSources)) {
        throw failure('CONTRACT', 'Decoded source evidence differs from the request')
      }
      return descriptor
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
