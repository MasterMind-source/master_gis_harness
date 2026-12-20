/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, resolve } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt, workflowContract } from './schema.ts'
import type { CallIdentity, Request } from './schema.ts'

type Receipt = ReturnType<typeof parseReceipt>

const ceilings = { maxFileBytes: 2_147_483_648, maxCells: 25_000_000, maxOutputBytes: 2_147_483_648, timeoutMs: 180_000 }

export class SurfaceRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || !isAbsolute(config.pdalBinary) || resolve(config.pdalBinary) !== config.pdalBinary || !/^\d+\.\d+\.\d+$/.test(config.pdalVersion) || !isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot) throw failure('CONTRACT', 'Configure canonical absolute backend paths and workspaceRoot')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) { const value = config[key]; if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`) }
    this.options = Object.assign({}, config)
  }

  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Surface worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active surface call to finish')
    const pending = this.run(request, root, caller, identity); this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python: _python, pdalBinary, pdalVersion, workspaceRoot, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => { if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Surface processing interrupted; inspect any durable output before retrying') }
    check(); if (!isAbsolute(root) || resolve(root) !== workspaceRoot) throw failure('WORKSPACE', 'Session workspace does not match the configured authorized root')
    const job = JSON.stringify({ request: request.args, root, pdalBinary, pdalVersion, limits, identity }); if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Surface request exceeds the job byte limit')
    return await withWorkspace({ worker: this.backend, fields: ['input'],
      governance: { workload: workflowContract.resourceClass, cpuThreads: 1 },
      target: 'output', stdoutBytes: 65536 }, JSON.parse(job) as object, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) } catch { throw failure('CONTRACT', 'Surface worker returned invalid JSON') }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code) && 'message' in value && typeof value.message === 'string') throw failure(value.code, value.message)
        throw failure('CONTRACT', 'Surface worker returned an invalid refusal')
      }

      const receipt = parseReceipt(value, request, identity, this.options)
      return receipt
    })
  }

  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled([this.pending]) }
}
