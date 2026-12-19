/** Managed GDAL/OGR provider worker with bounded receipts. @module */
import { withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, posix, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { parseReceipt, providerTool, type CallIdentity, type Receipt, type Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536_870_912, maxFeatures: 1_000_000, maxCells: 100_000_000,
  maxOutputBytes: 536_870_912, memoryBytes: 4_294_967_296, timeoutMs: 180_000,
}
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }

export class GdalOgrRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private disposed = false
  private unknownExit = false
  private readonly options: Config

  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!posix.isAbsolute(config.python) || posix.resolve(config.python) !== config.python
      || !isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot
      || !/^\d+\.\d+\.\d+$/.test(config.gdalVersion)) throw failure('CONTRACT', 'Configure canonical Python, workspaceRoot and GDAL version')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    this.options = Object.assign({}, config)
  }

  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.disposed || this.unknownExit) throw failure('BACKEND_UNAVAILABLE', 'GDAL/OGR worker is unavailable')
    if (this.pending) throw failure('BUSY', 'Wait for the active GDAL/OGR call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } finally { if (this.pending === pending) this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (!isAbsolute(root) || resolve(root) !== root) throw failure('WORKSPACE_REQUIRED', 'Session workspace must be an absolute canonical directory')
    const workspace = resolve(root)
    const configured = resolve(this.options.workspaceRoot)
    if (workspace !== configured && !workspace.startsWith(configured + sep)) throw failure('PATH_DENIED', 'Session workspace is outside the configured workspaceRoot')
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    if (isAborted(signal)) throw failure(caller.aborted ? 'CANCELLED' : 'TIMEOUT', 'GDAL/OGR call was interrupted')
    return await withWorkspace({ worker: this.backend, fields: ['input'],
      target: 'output', stdoutBytes: Math.max(1_048_576, this.options.maxOutputBytes) }, { tool: providerTool, request, root: workspace, limits: this.options, context: identity }, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) } catch { throw failure('CONTRACT', 'GDAL/OGR worker returned invalid JSON') }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        const refusal = value as { code?: unknown; message?: unknown }
        if (typeof refusal.code !== 'string' || typeof refusal.message !== 'string' || !/^[A-Z_]{1,40}$/.test(refusal.code)) throw failure('CONTRACT', 'Invalid GDAL/OGR refusal')
        throw failure(refusal.code, refusal.message)
      }
      return parseReceipt(value, request, identity, this.options)
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
