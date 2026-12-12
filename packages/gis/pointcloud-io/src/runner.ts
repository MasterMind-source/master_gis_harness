import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Config } from './index.ts'
import { parseReceipt, type Receipt } from './schema.ts'

const LIMITS = { maxFileBytes: 268435456, maxPoints: 5000000, maxOutputBytes: 536870912, timeoutMs: 180000 } as const
type Identity = { sessionId: string; callId: string; cwd: string; signal: AbortSignal }

export class PointCloudRunner {
  private active = false
  private disposed = false
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private child: ReturnType<LocalSubprocessRuntime['spawn']> | undefined
  constructor(private readonly ctx: Context, private readonly config: Config, private readonly backend: string) {
    if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new Error('BACKEND_UNAVAILABLE: local subprocess runtime required')
    for (const [key, ceiling] of Object.entries(LIMITS) as [keyof typeof LIMITS, number][]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) throw new Error(`CONTRACT: invalid ${key}`)
    }
    for (const path of [config.python, config.pdalBinary, config.workspaceRoot, backend]) if (!isAbsolute(path) || resolve(path) !== path) throw new Error('CONTRACT: configured paths must be canonical absolute paths')
  }
  execute(request: unknown, identity: Identity): Promise<Receipt> {
    if (this.active || this.disposed) return Promise.reject(Object.assign(new Error('PROCESS_FAILED: pointcloud runner is busy or disposed'), { code: 'PROCESS_FAILED' }))
    const p = this.run(request, identity); this.pending = p; return p
  }
  private async run(request: unknown, identity: Identity): Promise<Receipt> {
    this.active = true
    let temp: string | undefined
    let quiescent = true
    try {
      identity.signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
      const cwd = resolve(identity.cwd); const root = resolve(this.config.workspaceRoot)
      if (cwd !== root && !cwd.startsWith(root + '/')) throw Object.assign(new Error('PATH_DENIED: Session workspace is outside configured workspaceRoot'), { code: 'PATH_DENIED' })
      temp = await mkdtemp(join(tmpdir(), 'gis-pointcloud-io-'))
      const jobPath = join(temp, 'job.json')
      await writeFile(jobPath, JSON.stringify({ request, root: cwd, sessionId: identity.sessionId, callId: identity.callId, limits: { maxFileBytes: this.config.maxFileBytes, maxPoints: this.config.maxPoints, maxOutputBytes: this.config.maxOutputBytes }, pdalBinary: this.config.pdalBinary }), { flag: 'wx', mode: 0o600 })
      const signal = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
      const child = this.ctx.subprocess.spawn({ argv: [this.config.python, '-I', '-B', this.backend, '--job', jobPath], cwd: temp, signal, graceMs: 100, stdio: { stdin: 'ignore', stdout: { maxBytes: 4194304 }, stderr: { maxBytes: 32768 } }, env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, LC_ALL: 'C', LANG: 'C', PROJ_NETWORK: 'OFF', PDAL_DRIVER_PATH: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PYTHONPATH: '' } })
      this.child = child; quiescent = false
      const stop = () => { child.terminate() }; signal.addEventListener('abort', stop, { once: true })
      try {
        const [done, exited] = await Promise.allSettled([child.done, child.waitForExit()])
        if (exited.status !== 'fulfilled' || !exited.value) throw Object.assign(new Error('PROCESS_ALIVE: PDAL worker exit not confirmed'), { code: 'PROCESS_ALIVE' })
        quiescent = true
        if (done.status !== 'fulfilled' || signal.aborted) throw Object.assign(new Error('RECOVERY_REQUIRED: PDAL worker outcome is unknown'), { code: 'RECOVERY_REQUIRED' })
        const { exitCode } = done.value
        const output = child.collected.stdout?.readFrom(0)
        if ((exitCode !== 0 && exitCode !== 2) || !output || output.lossy) {
          throw Object.assign(new Error('RECOVERY_REQUIRED: PDAL worker failed or output was truncated'), { code: 'RECOVERY_REQUIRED' })
        }
        let value: unknown
        try { value = JSON.parse(output.text) } catch { throw Object.assign(new Error('RECOVERY_REQUIRED: invalid worker JSON'), { code: 'RECOVERY_REQUIRED' }) }
        if (exitCode === 2) {
          if (value && typeof value === 'object' && 'success' in value && value.success === false
            && 'code' in value && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.code)
            && 'message' in value && typeof value.message === 'string' && value.message.trim()) {
            throw Object.assign(new Error(`${value.code}: ${value.message}`), { code: value.code })
          }
          throw Object.assign(new Error('RECOVERY_REQUIRED: invalid PDAL worker refusal'), { code: 'RECOVERY_REQUIRED' })
        }
        const operation = request && typeof request === 'object' && 'operation' in request ? String(request.operation) : ''
        return parseReceipt(value, { operation, sessionId: identity.sessionId, callId: identity.callId, request })
      } finally { signal.removeEventListener('abort', stop); if (quiescent) this.child = undefined; else { this.disposed = true; child.terminate() } }
    } finally { if (temp && quiescent) await rm(temp, { recursive: true, force: true }); this.active = false }
  }
  async dispose(): Promise<void> {
    this.disposed = true; this.lifetime.abort(); this.child?.terminate()
    await Promise.allSettled([this.pending, this.child?.done, this.child?.waitForExit()])
  }
}
