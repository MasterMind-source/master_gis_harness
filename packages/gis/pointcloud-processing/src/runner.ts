/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { FilterError, type Identity, parseReceipt, type Receipt, type Request, validateRange, workflowContract } from './schema.ts'

const ceilings = { maxFileBytes: 64 * 1024 * 1024, maxPoints: 1_000_000, timeoutMs: 120_000 }

/** Runs at most one filter call and drains its managed process on disposal. */
export class FilterRunner {
  private readonly lifetime = new AbortController()

  private pending: Promise<Receipt> | undefined
  private unknownExit = false

  constructor(_ctx: Context, private readonly config: Config, private readonly backend: string) {

    for (const path of [config.python, config.workspaceRoot]) {
      if (!isAbsolute(path) || resolve(path) !== path) throw new FilterError('INVALID_CONFIG', 'Configure normalized absolute Python and workspace paths.')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > ceilings[key]) throw new FilterError('INVALID_CONFIG', `Invalid ${key}.`)
    }
  }

  /** Run a filter for a Session workspace.
   * @param request Tool arguments.
   * @param root Session workspace path.
   * @param caller Native cancellation signal.
   * @param identity Receipt identity.
   * @returns The published and verified output receipt.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: Identity): Promise<Receipt> {
    if (this.unknownExit) throw new FilterError('RECOVERY_REQUIRED', 'Previous process exit is unconfirmed. Check the process and workspace before retrying.')
    if (this.pending) throw new FilterError('BUSY', 'Wait for the active LAS filter call.')
    const subpath = relative(this.config.workspaceRoot, root)
    if (!isAbsolute(root) || resolve(root) !== root || subpath === '..' || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)) {
      throw new FilterError('PATH_DENIED', 'Session workspace is outside the configured root.')
    }
    validateRange(request)
    this.pending = this.run(request, root, caller, identity)
    try {
      return await this.pending
    } catch (error) {
      if (SandboxError.requiresInspection(error)) this.unknownExit = true
      throw error
    } finally {
      this.pending = undefined
    }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: Identity): Promise<Receipt> {
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([caller, this.lifetime.signal, deadline])
    const interruption = () => new FilterError(signal.reason === deadline.reason && deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Stopped before output publication.')
    if (isAborted(signal)) throw interruption()
    const { maxFileBytes, maxPoints } = this.config
    try {
      return await withWorkspace({ worker: this.backend, fields: ['input'],
        governance: { workload: workflowContract.resourceClass, cpuThreads: 1 },
        target: 'output', stdoutBytes: 8192, positional: true },
      { request, root, identity, maxFileBytes, maxPoints, timeoutMs: this.config.timeoutMs }, signal, (text) => {
        let value: unknown
        try { value = JSON.parse(text) } catch {
          throw new FilterError('RECOVERY_REQUIRED', 'Unreadable result. Check the destination before retrying.')
        }
        if (value && typeof value === 'object' && 'error' in value && 'message' in value
            && typeof value.error === 'string' && /^[A-Z_]{1,32}$/.test(value.error) && typeof value.message === 'string') {
          throw new FilterError(value.error, value.message)
        }
        return parseReceipt(value, request, identity)
      })
    } catch (error) {
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (isAborted(signal)) throw interruption()
      throw error
    }
  }

  /** Cancel and await the active subprocess before unloading. @returns Quiescence of the active call. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
