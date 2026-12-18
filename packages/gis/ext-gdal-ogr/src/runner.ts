/** Managed GDAL/OGR provider worker with bounded receipts. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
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

  constructor(private readonly ctx: Context, config: Config, private readonly backend: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw failure('BACKEND_UNAVAILABLE', 'Requires the native local subprocess provider')
    if (!isAbsolute(config.python) || resolve(config.python) !== config.python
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
    if (workspace !== configured && !workspace.startsWith(`${configured}/`)) throw failure('PATH_DENIED', 'Session workspace is outside the configured workspaceRoot')
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    if (isAborted(signal)) throw failure(caller.aborted ? 'CANCELLED' : 'TIMEOUT', 'GDAL/OGR call was interrupted')
    const directory = await mkdtemp(join(tmpdir(), 'gis-ext-gdal-ogr-'))
    let quiescent = true
    try {
      const job = join(directory, 'job.json')
      await writeFile(job, JSON.stringify({ tool: providerTool, request, root: workspace, limits: this.options, context: identity }), { flag: 'wx', mode: 0o600 })
      const handle = this.ctx.subprocess.spawn({
        argv: [this.options.python, '-I', '-B', this.backend, '--job', job], cwd: directory, signal, graceMs: 100,
        stdio: { stdin: 'ignore', stdout: { maxBytes: Math.max(1_048_576, this.options.maxOutputBytes) }, stderr: { maxBytes: 16_384 } },
        env: { HOME: directory, TMPDIR: directory, XDG_CACHE_HOME: directory, GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'TRUE', PROJ_NETWORK: 'OFF', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PYTHONPATH: '' },
      })
      quiescent = false
      const stop = () => { handle.terminate() }
      signal.addEventListener('abort', stop, { once: true })
      try {
        if (isAborted(signal)) stop()
        const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
        if (exited.status !== 'fulfilled' || !exited.value) { this.unknownExit = true; throw failure('PROCESS_ALIVE', 'Could not confirm GDAL/OGR worker exit') }
        quiescent = true
        if (isAborted(signal)) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'GDAL/OGR call was interrupted after worker exit')
        const stdout = handle.collected.stdout?.readFrom(0)
        if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) throw failure('BACKEND_ERROR', 'GDAL/OGR worker did not return a complete receipt')
        let value: unknown
        try { value = JSON.parse(stdout.text) } catch { throw failure('CONTRACT', 'GDAL/OGR worker returned invalid JSON') }
        if (value && typeof value === 'object' && 'success' in value && value.success === false) {
          const refusal = value as { code?: unknown; message?: unknown }
          if (typeof refusal.code !== 'string' || typeof refusal.message !== 'string' || !/^[A-Z_]{1,40}$/.test(refusal.code)) throw failure('CONTRACT', 'Invalid GDAL/OGR refusal')
          throw failure(refusal.code, refusal.message)
        }
        return parseReceipt(value, request, identity, this.options)
      } finally { signal.removeEventListener('abort', stop); if (!quiescent) handle.terminate() }
    } finally { if (quiescent && !this.unknownExit) await rm(directory, { recursive: true, force: true }) }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
