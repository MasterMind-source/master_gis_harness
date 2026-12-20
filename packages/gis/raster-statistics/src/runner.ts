/** Sandboxed worker execution and bounded receipt validation. @module */
import { resolveSandboxBudget, SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536870912, maxCells: Number.MAX_SAFE_INTEGER, maxZones: 100000, maxComparisons: Number.MAX_SAFE_INTEGER,
  maxOutputBytes: 8388608, memoryBytes: 4294967296, timeoutMs: 180000,
}



/** One local worker at a time; retain private files if process exit cannot be confirmed. */
export class StatisticsRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  /** Deployment bounds and packaged worker path. */
  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || config.python.includes('\0')
      || !config.trustedRoots.length
      || config.trustedRoots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))) {
      throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    if (config.memoryBytes < 1_073_741_824) throw failure('CONTRACT', 'Cold GDAL requires at least 1 GiB memoryBytes')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }

  /**
   * @param request - bounded statistics request.
   * @param root - authenticated Session workspace.
   * @param caller - native cancellation signal.
   * @param identity - authenticated Session and call IDs.
   * @returns Validated receipt after the worker exits and its temporary files are removed.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active statistics call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python: _python, trustedRoots, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => {
      if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
        'Statistics interrupted. If a complete output was already published, inspect it and choose a new name before retrying')
    }
    check()
    if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const { stagingBytes } = resolveSandboxBudget({ memoryBytes: limits.memoryBytes })
    // The sandbox mounts disk-backed scratch at /tmp. Workspace adapters set TMPDIR to their workspace scratch.
    const job = JSON.stringify({
      ...request, root, trustedRoots, diskScratchRoot: '/tmp', limits: { ...limits, stagingBytes }, context: identity,
    })
    if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Statistics request exceeds the job byte limit')
    return await withWorkspace({
      governance: { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: 16 },
      worker: this.backend, fields: ['input','mask','table','raster','zones'],
      target: 'output', stagingBytes, stdoutBytes: Math.max(limits.maxOutputBytes, 4096) }, JSON.parse(job) as object, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) } catch (error) {
        throw new Error('CONTRACT: Worker returned invalid JSON; inspect the destination before retrying', { cause: error })
      }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code)
          && 'message' in value && typeof value.message === 'string' && value.message.length <= 256) throw failure(value.code, value.message)
        throw failure('CONTRACT', 'Worker returned an invalid refusal')
      }
      if (Buffer.byteLength(text) > limits.maxOutputBytes) throw failure('CONTRACT', 'Worker receipt exceeded maxOutputBytes')
      const receipt = parseReceipt(value, request, identity, limits)
      return receipt
    })
  }

  /** Cancel the active call and await worker settlement before teardown. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
