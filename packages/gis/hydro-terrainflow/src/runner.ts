/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { emitReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

type ReceiptV2 = ReturnType<typeof emitReceiptV2<Receipt>>

const ceilings = {
  maxFileBytes: 536870912, maxCells: 262_144,
  maxOutputBytes: 67_108_864, memoryBytes: 4294967296, timeoutMs: 180000,
}



/** One local worker at a time; retain private files if process exit cannot be confirmed. */
export class HydroRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<ReceiptV2> | undefined
  private exitUnknown = false
  private readonly options: Config

  /** Deployment bounds and packaged worker path. */
  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || config.python.includes('\0')
      || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(config.gdalVersion) || config.pyshedsVersion !== '0.5'
      || !config.trustedRoots.length
      || config.trustedRoots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))) {
      throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    }
    if (!Number.isFinite(config.flatEpsilonMetres) || config.flatEpsilonMetres < 1e-8 || config.flatEpsilonMetres > 1e-5) {
      throw failure('CONTRACT', 'flatEpsilonMetres must be within 0.00000001–0.00001 m')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    if (config.memoryBytes < 1_073_741_824) throw failure('CONTRACT', 'The hydro worker requires at least 1 GiB memoryBytes')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }

  /**
   * @param request - bounded terrain request.
   * @param root - authenticated Session workspace.
   * @param caller - native cancellation signal.
   * @param identity - authenticated Session and call IDs.
   * @returns Published receipt with digest-bound facts validated before commit.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<ReceiptV2> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active terrain call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<ReceiptV2> {
    const { python: _python, trustedRoots, gdalVersion, pyshedsVersion, flatEpsilonMetres, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => {
      if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
        'Terrain processing interrupted. If a complete output was already published, inspect it and choose a new name before retrying')
    }
    check()
    if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const job = JSON.stringify({
      ...request, root, trustedRoots, gdalVersion, pyshedsVersion, flatEpsilonMetres, limits, context: identity,
    })
    if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Terrain request exceeds the job byte limit')
    return await withWorkspace({
      governance: { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: 16 },
      worker: this.backend, fields: ['dem'], target: 'output_dir', stdoutBytes: 16_384, directory: true,
    }, JSON.parse(job) as object, signal, text => emitReceiptV2(parseReceipt(text, request, identity, this.options)))
  }

  /** Cancel the active call and await worker settlement before teardown. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
