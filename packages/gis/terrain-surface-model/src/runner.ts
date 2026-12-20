/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = { maxFileBytes: 536870912, maxCells: 100000000, maxOutputBytes: 536870912, memoryBytes: 8589934592, timeoutMs: 180000 }

export class SurfaceModelRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config
  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(config.gdalVersion) || !config.trustedRoots.length || config.trustedRoots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root)) throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) { const value = config[key]; if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`) }
    if (config.memoryBytes < 1073741824) throw failure('CONTRACT', 'memoryBytes must be at least 1 GiB')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active terrain call to finish')
    const pending = this.run(request, root, caller, identity); this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }
  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python: _python, trustedRoots, gdalVersion, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => { if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Terrain processing interrupted; inspect any durable output before retrying') }
    check(); if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const job = JSON.stringify({ ...request, root, trustedRoots, gdalVersion, limits, context: identity }); if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Terrain request exceeds the job byte limit')
    return await withWorkspace({
      governance: { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: 16 },
      worker: this.backend, fields: ['observations','dem','surface_a','surface_b','profile_line'],
      target: 'output', stdoutBytes: 32768 }, JSON.parse(job) as object, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) } catch (error) { throw new Error('CONTRACT: Worker returned invalid JSON', { cause: error }) }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) { if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code) && 'message' in value && typeof value.message === 'string' && value.message.length <= 256) throw failure(value.code, value.message); throw failure('CONTRACT', 'Worker returned an invalid refusal') }
      const receipt = parseReceipt(value, request, identity, this.options)
      return receipt
    })
  }
  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled([this.pending]) }
}
