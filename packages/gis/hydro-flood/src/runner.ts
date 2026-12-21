/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt, type CallIdentity, type Receipt, type Request } from './schema.ts'
import { governance } from './v8.ts'

const ceilings = {
  maxFileBytes: 536_870_912, maxCells: 4096 ** 2, maxOutputBytes: 134_217_728,
  memoryBytes: 8_589_934_592, timeoutMs: 180_000,
}

/** Run one flood scenario at a time and block new calls when settlement is unknown. */
export class FloodRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  /** Validate deployment bounds before tool admission. */
  constructor(_ctx: Context, config: Config, private readonly backend: string) {
    const canonical = (path: string) => isAbsolute(path) && resolve(path) === path && !path.includes('\0')
    if (!canonical(config.python) || !canonical(config.grassBinary) || config.grassVersion !== '8.4.1'
      || !/^\d+\.\d+\.\d+$/u.test(config.gdalVersion) || !config.trustedRoots.length
      || config.trustedRoots.some(root => root === sep || !canonical(root))) {
      throw failure('CONTRACT', 'Configure canonical Python, GRASS 8.4.1, GDAL and trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) {
        throw failure('CONTRACT', `Invalid host budget ${key}`)
      }
    }
    if (config.memoryBytes < 1_073_741_824) throw failure('CONTRACT', 'Flood worker requires at least 1 GiB')
    const fields: Readonly<Config> = config
    this.options = { ...fields, trustedRoots: [...config.trustedRoots] }
  }

  /**
   * @param request - Resolved static flood request.
   * @param root - Authorized Session workspace.
   * @param caller - Caller cancellation signal.
   * @param identity - Session and tool call identity.
   * @returns Validated result after the sandbox publishes the complete bundle.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker unavailable')
    if (this.pending) throw failure('BUSY', 'Wait for the active flood call')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally {
      this.pending = undefined
    }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python: _python, trustedRoots, grassBinary, grassVersion, gdalVersion, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const job = { ...request, root, trustedRoots, grassBinary, grassVersion, gdalVersion, limits, context: identity }
    if (Buffer.byteLength(JSON.stringify(job)) > 65_536) throw failure('INPUT', 'Flood request exceeds the job byte limit')
    return await withWorkspace({
      worker: this.backend, fields: ['dem'], governance, target: 'output_dir', stdoutBytes: 32_768, directory: true,
    }, job, signal, (text) => {
      let value: unknown
      try { value = JSON.parse(text) }
      catch (_invalidJson) { throw failure('CONTRACT', 'Flood worker returned invalid JSON') }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/u.test(value.code)
          && 'message' in value && typeof value.message === 'string' && value.message.length <= 256) {
          throw failure(value.code, value.message)
        }
        throw failure('CONTRACT', 'Flood worker returned an invalid refusal')
      }
      return parseReceipt(value, request, identity, this.options)
    })
  }

  /** Cancel active work and wait for worker settlement. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
