/** Fixed interpreter runner through the existing managed subprocess provider. @module */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, open, rm, stat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { canonicalJson, ceilings, parseReceipt } from './schema.ts'
import type { Receipt } from './schema.ts'

/** Fixed-profile GDAL conversion service owned by the plugin lifecycle. */
export class Converter {
  private active = false
  private disposed = false
  private readonly lifetime = new AbortController()
  private pending: Promise<unknown> | undefined
  private readonly children = new Set<ReturnType<LocalSubprocessRuntime['spawn']>>()
  private readonly pythonModule: string
  private readonly options: Config

  /** @param ctx - native subprocess and tool services. @param options - absolute interpreter, package module and deployment budgets. */
  constructor(private readonly ctx: Context, options: Config, modulePath: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new Error('GIS conversion requires the existing local subprocess provider')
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
    let temp: string | undefined
    let quiescent = true
    try {
      identity.signal.throwIfAborted()
      const workspace = resolve(identity.cwd)
      const root = resolve(this.options.workspaceRoot)
      if (!workspace.startsWith(root + '/') && workspace !== root) throw Object.assign(new Error('PATH_DENIED: Session workspace is outside configured workspaceRoot'), { code: 'PATH_DENIED' })
      const workspaceStat = await stat(workspace, { bigint: true })
      if (!workspaceStat.isDirectory()) throw Object.assign(new Error('PATH_DENIED: Session workspace is not a directory'), { code: 'PATH_DENIED' })
      temp = await mkdtemp(join(tmpdir(), 'gis-convert-job-'))
      const jobPath = join(temp, 'job.json')
      const manifestText = await readFile(this.options.runtimeManifest, 'utf8')
      if (manifestText.length > 4194304) throw new Error('BACKEND_UNAVAILABLE: runtime manifest exceeds limit')
      const runtimeManifest: unknown = JSON.parse(manifestText)
      const job = { runtimeManifest, request: input, root: workspace, sessionId: identity.sessionId, callId: identity.callId, limits: {
        maxFileBytes: this.options.maxFileBytes, maxBatchBytes: this.options.maxBatchBytes,
        maxFeatures: this.options.maxFeatures, maxCells: this.options.maxCells, maxOutputBytes: this.options.maxOutputBytes,
      } }
      const file = await open(jobPath, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(job)); await file.sync() } finally { await file.close() }
      identity.signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      const combined = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
      const handle = this.ctx.subprocess.spawn({ argv: [this.options.python, '-I', '-B', this.pythonModule, '--job', jobPath], cwd: workspace,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4194304 }, stderr: { maxBytes: 16384 } }, graceMs: 100, signal: combined,
        env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, CPL_TMPDIR: temp, GDAL_DRIVER_PATH: 'disable', GDAL_SKIP: 'VRT', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_CONFIG_FILE: '/dev/null', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'FALSE', PROJ_NETWORK: 'OFF', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
      })
      this.children.add(handle)
      quiescent = false
      const stop = () => { handle.terminate() }
      combined.addEventListener('abort', stop, { once: true })
      try {
        if (combined.aborted) stop()
        const [direct, range] = await Promise.allSettled([handle.done, handle.waitForExit()])
        if (range.status === 'rejected' || !range.value) throw Object.assign(new Error('PROCESS_ALIVE: Could not prove GDAL worker quiescence; inspect outputDir before retry'), { code: 'PROCESS_ALIVE' })
        quiescent = true
        if (direct.status === 'rejected') throw Object.assign(new Error('RECOVERY_REQUIRED: Worker outcome unknown; inspect outputDir/receipt.json before retry'), { code: 'RECOVERY_REQUIRED' })
        const outcome = direct.value
        if (combined.aborted) throw Object.assign(new Error('RECOVERY_REQUIRED: Conversion interrupted; inspect outputDir/receipt.json and private staging before retry'), { code: 'RECOVERY_REQUIRED' })
        const stdout = handle.collected.stdout?.readFrom(0)
        if (outcome.exitCode !== 0 || !stdout || stdout.lossy) throw Object.assign(new Error('RECOVERY_REQUIRED: GDAL worker failed or output was truncated; inspect outputDir before retry'), { code: 'RECOVERY_REQUIRED' })
        const result: unknown = JSON.parse(stdout.text)
        if (!result || typeof result !== 'object' || !('success' in result)) throw new Error('Invalid conversion receipt')
        if (!result.success && 'code' in result && typeof result.code === 'string'
          && 'message' in result && typeof result.message === 'string') {
          throw Object.assign(new Error(`${result.code}: ${result.message}`), { code: result.code })
        }
        return parseReceipt(result, { request: input, limits: job.limits, sessionId: identity.sessionId, callId: identity.callId, runtimeHash: createHash('sha256').update(canonicalJson(runtimeManifest)).digest('hex') })
      } finally {
        combined.removeEventListener('abort', stop)
        if (quiescent) this.children.delete(handle)
        else { this.disposed = true; handle.terminate() }
      }
    } finally {
      if (temp && quiescent) await rm(temp, { recursive: true, force: true })
      this.active = false
    }
  }

  /** Wait until every owned subprocess has exited before service disposal completes. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    const active = [...this.children]
    for (const child of active) child.terminate()
    await Promise.allSettled([this.pending, ...active.flatMap(child => [child.done, child.waitForExit()])])
  }
}
