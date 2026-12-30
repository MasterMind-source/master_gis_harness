/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, parse, posix, resolve } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt, productionTool } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536870912, maxZones: 1000,
  maxOutputBytes: 16777216, memoryBytes: 4294967296, timeoutMs: 180000,
}



/** One local worker at a time; retain private files if process exit cannot be confirmed. */
export class ProductionRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  /** Deployment bounds and packaged worker path. */
  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!posix.isAbsolute(config.python) || posix.resolve(config.python) !== config.python || config.python.includes('\0')
      || !posix.isAbsolute(config.qgisPrefix) || posix.resolve(config.qgisPrefix) !== config.qgisPrefix || config.qgisPrefix.includes('\0')
      || !/^[A-Za-z0-9_.-]{1,80}$/.test(config.qgisVersion)
      || !config.trustedRoots.length
      || config.trustedRoots.some(root => !isAbsolute(root) || root === parse(root).root || resolve(root) !== root || root.includes('\0'))) {
      throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    if (config.memoryBytes < 1_073_741_824) throw failure('CONTRACT', 'PyQGIS requires at least 1 GiB memoryBytes')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }

  /**
   * @param request - bounded layout request.
   * @param root - authenticated Session workspace.
   * @param caller - native cancellation signal.
   * @param identity - authenticated Session and call IDs.
   * @returns Validated receipt after the worker exits and its temporary files are removed.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active layout call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python: _python, trustedRoots, qgisPrefix, qgisVersion, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => {
      if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
        'Layout interrupted. If a complete output was already published, inspect it and choose a new name before retrying')
    }
    check()
    if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const job = JSON.stringify({ tool: productionTool, args: request, root, trustedRoots, qgisPrefix,
      qgisVersion, limits, context: identity })
    if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Layout request exceeds the job byte limit')
    return await withWorkspace({ worker: this.backend, fields: ['raster','overlay','style','qaRaster'],
      target: 'output', stdoutBytes: Math.max(limits.maxOutputBytes, 4096) }, JSON.parse(job) as object, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) } catch (error) {
        throw new Error('CONTRACT: Worker returned invalid JSON; inspect the destination before retrying', { cause: error })
      }
      if (value && typeof value === 'object') {
        if ('error' in value) throw SandboxError.fromDiagnostic(value.error)
        if ('success' in value && value.success === false) {
          switch ('code' in value && value.code) {
            case 'PIXEL_LIMIT': throw failure('PIXEL_LIMIT', 'Reduce the page size or DPI to fit 4800 pixels per side and 16 million pixels total.')
            case 'OUTPUT_SIZE': throw failure('OUTPUT_SIZE', 'Reduce the map DPI to fit maxOutputBytes.')
            case 'MISSING_GLYPH': throw failure('MISSING_GLYPH', 'Install a font covering the map title and legend.')
            case 'LAYOUT': throw failure('LAYOUT', 'Check the title length, legend and map scale.')
            default: throw SandboxError.fromDiagnostic(undefined)
          }
        }
      }
      if (Buffer.byteLength(text) > limits.maxOutputBytes) throw failure('CONTRACT', 'Worker receipt exceeded maxOutputBytes')
      const receipt = parseReceipt(value, request, identity, this.options)
      return receipt
    })
  }

  /** Cancel the active call and await worker settlement before teardown. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
