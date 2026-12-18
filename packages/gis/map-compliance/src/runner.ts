/** Single-call local subprocess ownership and bounded receipt transport. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt, complianceTool } from './schema.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536870912, maxZones: 1000,
  maxOutputBytes: 8388608, memoryBytes: 4294967296, timeoutMs: 180000,
}

/** Verify the bounded JSON report returned by the local worker before issuing the native receipt. */
async function verifyOutput(root: string, output: Receipt['report'], signal: AbortSignal) {
  const path = resolve(root, output.path)
  const inside = relative(root, path)
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) || await realpath(path) !== path) {
    throw failure('OUTPUT_CHANGED', 'Compliance report moved outside its Session location')
  }
  const held = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const before = await held.stat({ bigint: true })
    if (!before.isFile() || before.size !== BigInt(output.sizeBytes)) throw failure('OUTPUT_CHANGED', 'Compliance report size changed')
    const hash = createHash('sha256')
    const chunk = Buffer.alloc(Math.min(65536, output.sizeBytes))
    for (let offset = 0; offset < output.sizeBytes;) {
      signal.throwIfAborted()
      const size = Math.min(chunk.length, output.sizeBytes - offset)
      const { bytesRead } = await held.read(chunk, 0, size, offset)
      if (!bytesRead) throw failure('OUTPUT_CHANGED', 'Compliance report shrank during verification')
      hash.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await lstat(path, { bigint: true })
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || after.ctimeNs !== before.ctimeNs || await realpath(path) !== path || hash.digest('hex') !== output.sha256) {
      throw failure('OUTPUT_CHANGED', 'Published report changed during verification')
    }
  } finally { await held.close() }
}

/** One local worker at a time; retain private files if process exit cannot be confirmed. */
export class ComplianceRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  /** Native subprocess, deployment bounds, and the installed engine path. */
  constructor(private readonly ctx: Context, config: Config, private readonly backend: string) {
    if (process.platform !== 'linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) {
      throw failure('BACKEND_UNAVAILABLE', 'Requires the Linux native local subprocess provider')
    }
    if (!isAbsolute(config.python) || resolve(config.python) !== config.python || config.python.includes('\0')
      || !isAbsolute(config.qgisPrefix) || resolve(config.qgisPrefix) !== config.qgisPrefix || config.qgisPrefix.includes('\0')
      || !/^[A-Za-z0-9_.-]{1,80}$/.test(config.qgisVersion)
      || !config.trustedRoots.length
      || config.trustedRoots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))) {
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
    try { return await pending } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const { python, trustedRoots, qgisPrefix, qgisVersion, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const check = () => {
      if (signal.aborted) throw failure(caller.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
        'Layout interrupted. If a complete output was already published, inspect it and choose a new name before retrying')
    }
    check()
    if (!isAbsolute(root)) throw failure('WORKSPACE', 'Session cwd must be absolute')
    const job = JSON.stringify({ tool: complianceTool, args: request, root, trustedRoots, qgisPrefix,
      qgisVersion, limits, context: identity })
    if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Layout request exceeds the job byte limit')
    const directory = await mkdtemp(join(tmpdir(), 'gis-map-compliance-'))
    try {
      const jobPath = join(directory, 'job.json')
      await writeFile(jobPath, job, { mode: 0o600, flag: 'wx' })
      check()
      const handle = this.ctx.subprocess.spawn({
        argv: [python, '-I', '-B', this.backend, '--job', jobPath], cwd: directory, signal, graceMs: 100,
        stdio: { stdin: 'ignore', stdout: { maxBytes: Math.max(limits.maxOutputBytes, 4096) }, stderr: { maxBytes: 4096 } },
        env: {
          HOME: directory, TMPDIR: directory, XDG_RUNTIME_DIR: directory, XDG_CACHE_HOME: directory, LC_ALL: 'C', LANG: 'C',
          DISPLAY: '', WAYLAND_DISPLAY: '', QT_QPA_PLATFORM: 'offscreen', QT_QPA_PLATFORMTHEME: '', QT_STYLE_OVERRIDE: 'Fusion',
          GDAL_CONFIG_FILE: '/dev/null', GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable',
          GDAL_PAM_ENABLED: 'NO', PROJ_NETWORK: 'OFF', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1',
        },
      })
      const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
      if (exit.status !== 'fulfilled' || !exit.value) {
        this.exitUnknown = true
        handle.terminate()
        throw failure('TERMINATION_UNKNOWN', 'Could not verify worker exit; temporary files retained for host review')
      }
      check()
      const stdout = handle.collected.stdout?.readFrom(0)
      if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) {
        throw failure('BACKEND_ERROR', 'PyQGIS worker did not return a complete receipt; check the backend and destination before retrying')
      }
      let value: unknown
      try { value = JSON.parse(stdout.text) } catch (error) {
        throw new Error('CONTRACT: Worker returned invalid JSON; inspect the destination before retrying', { cause: error })
      }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code)
          && 'message' in value && typeof value.message === 'string' && value.message.length <= 256) throw failure(value.code, value.message)
        throw failure('CONTRACT', 'Worker returned an invalid refusal')
      }
      if (Buffer.byteLength(stdout.text) > limits.maxOutputBytes) throw failure('CONTRACT', 'Worker receipt exceeded maxOutputBytes')
      const receipt = parseReceipt(value, request, identity, this.options)
      await verifyOutput(root, receipt.report, signal)
      check()
      return receipt
    } finally {
      if (!this.exitUnknown) await rm(directory, { recursive: true, force: true })
    }
  }

  /** Cancel the active call and await worker settlement before teardown. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
