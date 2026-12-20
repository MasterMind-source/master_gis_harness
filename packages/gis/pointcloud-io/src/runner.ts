import { SandboxError, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Config } from './index.ts'
import { parseReceipt, type Receipt } from './schema.ts'

const LIMITS = { maxFileBytes: 268435456, maxPoints: 5000000, maxOutputBytes: 536870912, timeoutMs: 180000 } as const
const receiptLimit = 4_194_304
type Identity = { sessionId: string; callId: string; cwd: string; signal: AbortSignal }

/**
 * Match the published manifest against the PDAL readback before the sandbox commits.
 * @param receipt - Validated worker result.
 * @param manifest - Parsed manifest from the private output directory.
 * @returns Whether the manifest describes exactly the verified output files.
 */
export function matchesPointCloudManifest(receipt: Receipt, manifest: unknown): boolean {
  const { tool, operation, outputs } = receipt
  return isDeepStrictEqual(manifest, { tool, operation, outputs })
}

export class PointCloudRunner {
  private active = false
  private disposed = false
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined

  constructor(_ctx: Context, private readonly config: Config, private readonly backend: string) {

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
    try {
      identity.signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
      const cwd = resolve(identity.cwd); const root = resolve(this.config.workspaceRoot)
      if (cwd !== root && !cwd.startsWith(root + sep)) throw Object.assign(new Error('PATH_DENIED: Session workspace is outside configured workspaceRoot'), { code: 'PATH_DENIED' })
      const { maxFileBytes, maxPoints, maxOutputBytes, pdalBinary } = this.config
      const job = { request, root: cwd, sessionId: identity.sessionId, callId: identity.callId,
        limits: { maxFileBytes, maxPoints, maxOutputBytes }, pdalBinary }
      const signal = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
      return await withWorkspace({
        governance: { workload: 'pointcloud_3d', cpuThreads: 1 },
        worker: this.backend, fields: ['input'], target: 'output_dir', stdoutBytes: receiptLimit,
        directory: true, extras: ['manifest.json'],
      }, job, signal, async (text, output) => {
        const value: unknown = JSON.parse(text)
        if (value && typeof value === 'object' && 'success' in value && value.success === false
          && 'code' in value && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.code)
          && 'message' in value && typeof value.message === 'string' && value.message.trim()) {
          throw Object.assign(new Error(`${value.code}: ${value.message}`), { code: value.code })
        }
        const operation = request && typeof request === 'object' && 'operation' in request ? String(request.operation) : ''
        const receipt = parseReceipt(value, { operation, sessionId: identity.sessionId, callId: identity.callId, request })
        if (receipt.operation !== 'inspect') {
          const path = join(output, 'manifest.json')
          if ((await stat(path)).size > receiptLimit) throw new SandboxError('OUTPUT_QC_FAILED')
          const staged = await readFile(path, { encoding: 'utf8', signal })
          let manifest: unknown
          try { manifest = JSON.parse(staged) }
          catch (_invalidManifestJson) { throw new SandboxError('OUTPUT_QC_FAILED') }
          if (!matchesPointCloudManifest(receipt, manifest)) throw new SandboxError('OUTPUT_QC_FAILED')
        }
        return receipt
      })
    } finally { this.active = false }
  }
  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
