/** Bounded subprocess runner for pointcloud.surface. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { constants, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = { maxFileBytes: 2_147_483_648, maxCells: 25_000_000, maxOutputBytes: 2_147_483_648, timeoutMs: 180_000 }

async function verifyOutput(root: string, output: Receipt['output'], signal: AbortSignal) {
  const path = resolve(root, output.path)
  const inside = relative(root, path)
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) || await realpath(path) !== path) throw failure('OUTPUT_CHANGED', 'Output moved outside the authorized Session workspace')
  const held = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await held.stat({ bigint: true })
    if (!before.isFile() || before.size !== BigInt(output.sizeBytes)) throw failure('OUTPUT_CHANGED', 'Published output size changed')
    const hash = createHash('sha256'); const stream = createReadStream(path)
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected a binary stream')
      signal.throwIfAborted(); hash.update(chunk) }
    const after = await lstat(path, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.ctimeNs !== before.ctimeNs || hash.digest('hex') !== output.sha256 || await realpath(path) !== path) throw failure('OUTPUT_CHANGED', 'Published output identity changed during verification')
  } finally { await held.close() }
}

export class SurfaceRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  constructor(private readonly ctx: Context, config: Config, private readonly backend: string) {
    if (process.platform !== 'linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) throw failure('BACKEND_UNAVAILABLE', 'Requires the Linux native local subprocess provider')
    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || !isAbsolute(config.pdalBinary) || resolve(config.pdalBinary) !== config.pdalBinary || !/^\d+\.\d+\.\d+$/.test(config.pdalVersion) || !isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot) throw failure('CONTRACT', 'Configure canonical absolute backend paths and workspaceRoot')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) { const value = config[key]; if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`) }
    this.options = Object.assign({}, config)
  }

  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Surface worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active surface call to finish')
    const pending = this.run(request, root, caller, identity); this.pending = pending
    try { return await pending } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python, pdalBinary, pdalVersion, workspaceRoot, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => { if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Surface processing interrupted; inspect any durable output before retrying') }
    check(); if (!isAbsolute(root) || resolve(root) !== workspaceRoot) throw failure('WORKSPACE', 'Session workspace does not match the configured authorized root')
    const job = JSON.stringify({ request: request.args, root, pdalBinary, pdalVersion, limits, identity }); if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Surface request exceeds the job byte limit')
    const directory = await mkdtemp(join(tmpdir(), 'gis-pointcloud-surface-'))
    try {
      const jobPath = join(directory, 'job.json'); await writeFile(jobPath, job, { mode: 0o600, flag: 'wx' }); check()
      const handle = this.ctx.subprocess.spawn({ argv: [python, '-I', '-B', this.backend, '--job', jobPath], cwd: directory, signal, graceMs: 200, stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 8192 } }, env: { HOME: directory, TMPDIR: directory, XDG_RUNTIME_DIR: directory, XDG_CACHE_HOME: directory, LC_ALL: 'C', LANG: 'C', GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PAM_ENABLED: 'NO', PROJ_NETWORK: 'OFF', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' } })
      const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
      if (exit.status !== 'fulfilled' || !exit.value) { this.exitUnknown = true; handle.terminate(); throw failure('TERMINATION_UNKNOWN', 'Could not verify surface worker exit') }
      check(); const stdout = handle.collected.stdout?.readFrom(0)
      if (done.status !== 'fulfilled' || !stdout || stdout.lossy) {
        throw failure('BACKEND_ERROR', 'Surface worker did not return a complete receipt')
      }
      const { exitCode } = done.value
      if (exitCode !== 0 && exitCode !== 2) {
        throw failure('BACKEND_ERROR', 'Surface worker did not return a complete receipt')
      }
      let value: unknown; try { value = JSON.parse(stdout.text) } catch { throw failure('CONTRACT', 'Surface worker returned invalid JSON') }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code) && 'message' in value && typeof value.message === 'string') throw failure(value.code, value.message)
        throw failure('CONTRACT', 'Surface worker returned an invalid refusal')
      }
      if (exitCode === 2) throw failure('CONTRACT', 'Surface worker exited without a refusal receipt')
      const receipt = parseReceipt(value, request, identity, this.options)
      await verifyOutput(root, receipt.output, signal); check(); return receipt
    } finally { if (!this.exitUnknown) await rm(directory, { recursive: true, force: true }) }
  }

  async dispose(): Promise<void> { this.lifetime.abort(); await Promise.allSettled([this.pending]) }
}
