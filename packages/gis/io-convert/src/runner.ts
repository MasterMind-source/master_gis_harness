/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'

import { stat, readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { canonicalJson, ceilings, parseReceipt } from './schema.ts'
import type { Receipt } from './schema.ts'

const receiptLimit = 4_194_304

/**
 * Match the staged receipt against the worker readback. The worker can append a
 * parent-directory durability warning to stdout after writing the staged receipt.
 * @param receipt - Validated worker result.
 * @param staged - Parsed receipt.json from the private output.
 * @returns Whether the staged file carries the same conversion evidence.
 */
export function matchesStagedReceipt(receipt: Receipt, staged: unknown): boolean {
  return isDeepStrictEqual(staged, { ...receipt, cleanupWarnings: [] })
}

/** Fixed-profile GDAL conversion service owned by the plugin lifecycle. */
export class Converter {
  private active = false
  private disposed = false
  private readonly lifetime = new AbortController()
  private pending: Promise<unknown> | undefined

  private readonly pythonModule: string
  private readonly options: Config

  /** @param ctx - Native DSH services. @param options - absolute interpreter, package module and deployment budgets. */
  constructor(_ctx: Context, options: Config, modulePath: string) {

    if (!isAbsolute(options.python) || !isAbsolute(options.runtimeManifest) || !isAbsolute(options.workspaceRoot) || !isAbsolute(modulePath)) throw new Error('GIS conversion requires absolute configured paths')
    if (options.timeoutMs <= 0 || options.timeoutMs > 180000 || !Number.isSafeInteger(options.timeoutMs)) throw new Error('GIS conversion timeout must be a positive safe integer')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      if (!Number.isSafeInteger(options[key]) || options[key] <= 0 || options[key] > ceilings[key]) throw new Error(`GIS conversion ${key} must be a positive safe integer`)
    }
    this.options = options
    this.pythonModule = modulePath
  }

  /** @param input - frozen model arguments. @param identity - authenticated native execution. @returns complete receipt. */
  convert(input: unknown, identity: { sessionId: string; cwd: string | undefined; callId: string; signal: AbortSignal }): Promise<Receipt> {
    if (this.active || this.disposed) return Promise.reject(new Error('PROCESS_FAILED: converter unavailable or busy'))
    const pending = this.run(input, identity)
    this.pending = pending
    return pending
  }

  /** @param input - model arguments and authenticated execution metadata. @returns canonical receipt or a stable refusal. */
  private async run(
    input: unknown,
    identity: { sessionId: string; cwd: string | undefined; callId: string; signal: AbortSignal },
  ): Promise<Receipt> {
    if (this.disposed) throw new Error('PROCESS_FAILED: converter has been disposed')
    if (this.active) throw new Error('PROCESS_FAILED: converter is busy; retry after its current batch settles')
    if (!identity.cwd || !isAbsolute(identity.cwd)) throw Object.assign(new Error('WORKSPACE_REQUIRED: Session has no absolute working directory'), { code: 'WORKSPACE_REQUIRED' })
    this.active = true
    try {
      identity.signal.throwIfAborted()
      const workspace = resolve(identity.cwd)
      const root = resolve(this.options.workspaceRoot)
      if (!workspace.startsWith(root + '/') && workspace !== root) throw Object.assign(new Error('PATH_DENIED: Session workspace is outside configured workspaceRoot'), { code: 'PATH_DENIED' })
      const workspaceStat = await stat(workspace, { bigint: true })
      if (!workspaceStat.isDirectory()) throw Object.assign(new Error('PATH_DENIED: Session workspace is not a directory'), { code: 'PATH_DENIED' })
      const manifestText = await readFile(this.options.runtimeManifest, 'utf8')
      if (manifestText.length > 4194304) throw new Error('BACKEND_UNAVAILABLE: runtime manifest exceeds limit')
      const runtimeManifest: unknown = JSON.parse(manifestText)
      const job = { runtimeManifest, request: input, root: workspace, sessionId: identity.sessionId, callId: identity.callId, limits: {
        maxFileBytes: this.options.maxFileBytes, maxBatchBytes: this.options.maxBatchBytes,
        maxFeatures: this.options.maxFeatures, maxCells: this.options.maxCells, maxOutputBytes: this.options.maxOutputBytes,
      } }
      identity.signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      const combined = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
      return await withWorkspace({
        governance: { workload: 'standard', cpuThreads: 1, gdalCacheMiB: 32 },
        worker: this.pythonModule, fields: ['items'], target: 'outputDir', stdoutBytes: receiptLimit,
        directory: true, extras: ['receipt.json'],
      }, job, combined, async (text, output) => {
        const result: unknown = JSON.parse(text)
        if (!result || typeof result !== 'object' || !('success' in result)) throw new Error('Invalid conversion receipt')
        if (!result.success && 'code' in result && typeof result.code === 'string'
          && 'message' in result && typeof result.message === 'string') {
          throw Object.assign(new Error(`${result.code}: ${result.message}`), { code: result.code })
        }
        const receipt = parseReceipt(result, { request: input, limits: job.limits, sessionId: identity.sessionId, callId: identity.callId, runtimeHash: createHash('sha256').update(canonicalJson(runtimeManifest)).digest('hex') })
        const path = join(output, 'receipt.json')
        if ((await stat(path)).size > receiptLimit) throw new SandboxError('OUTPUT_QC_FAILED')
        const staged = await readFile(path, { encoding: 'utf8', signal: combined })
        let readback: unknown
        try { readback = JSON.parse(staged) }
        catch (_invalidReceiptJson) { throw new SandboxError('OUTPUT_QC_FAILED') }
        if (!matchesStagedReceipt(receipt, readback)) throw new SandboxError('OUTPUT_QC_FAILED')
        return receipt
      })
    } finally {
      this.active = false
    }
  }

  /** Wait until every owned subprocess has exited before service disposal completes. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
