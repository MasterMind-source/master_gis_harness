/** Native subprocess ownership for the LAS filter. @module */
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Config } from './index.ts'
import { FilterError, type Identity, parseReceipt, type Receipt, type Request } from './schema.ts'

const ceilings = { maxFileBytes: 64 * 1024 * 1024, maxPoints: 1_000_000, timeoutMs: 120_000 }

async function couldHavePublished(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, 'publishing'))
    return true
  } catch (error) {
    return !(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
  }
}

/** Runs at most one filter call and drains its managed process on disposal. */
export class FilterRunner {
  private readonly lifetime = new AbortController()
  private readonly runtime: LocalSubprocessRuntime
  private pending: Promise<Receipt> | undefined
  private unknownExit = false

  constructor(ctx: Context, private readonly config: Config, private readonly backend: string) {
    if (process.platform !== 'linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) {
      throw new FilterError('BACKEND_UNAVAILABLE', 'The LAS filter requires the Linux local subprocess provider.')
    }
    this.runtime = ctx.subprocess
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
    this.pending = this.run(request, root, caller, identity)
    try { return await this.pending } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: Identity): Promise<Receipt> {
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([caller, this.lifetime.signal, deadline])
    const interruption = () => new FilterError(signal.reason === deadline.reason && deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Stopped before output publication.')
    if (isAborted(signal)) throw interruption()
    const directory = await mkdtemp(join(tmpdir(), 'gis-pointcloud-processing-'))
    try {
      const job = join(directory, 'job.json')
      const { maxFileBytes, maxPoints } = this.config
      await writeFile(job, JSON.stringify({ request, root, identity, maxFileBytes, maxPoints, timeoutMs: this.config.timeoutMs }), { flag: 'wx', mode: 0o600 })
      if (isAborted(signal)) throw interruption()
      const handle = this.runtime.spawn({
        argv: [this.config.python, '-I', '-B', this.backend, job], cwd: directory, signal, graceMs: 200,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } },
        env: {
          HOME: directory, TMPDIR: directory, XDG_CACHE_HOME: directory, LD_PRELOAD: undefined,
          LD_LIBRARY_PATH: undefined, LD_AUDIT: undefined, LC_ALL: 'C', LANG: 'C',
        },
      })
      const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
      if (exited.status !== 'fulfilled' || !exited.value) {
        this.unknownExit = true
        handle.terminate()
        throw new FilterError('PROCESS_ALIVE', 'Process exit is unconfirmed. Check the process and workspace before retrying.')
      }
      const output = handle.collected.stdout?.readFrom(0)
      if (done.status === 'fulfilled' && done.value.exitCode === 0 && output && !output.lossy) {
        let value: unknown
        try { value = JSON.parse(output.text) } catch {
          throw new FilterError('RECOVERY_REQUIRED', 'Unreadable result. Check the destination before retrying.')
        }
        if (value && typeof value === 'object' && 'error' in value && 'message' in value
          && typeof value.error === 'string' && /^[A-Z_]{1,32}$/.test(value.error) && typeof value.message === 'string') {
          throw new FilterError(value.error, value.message)
        }
        return parseReceipt(value, request, identity)
      }
      if (await couldHavePublished(directory)) {
        throw new FilterError('RECOVERY_REQUIRED', 'Output may have been published. Check the destination before retrying.')
      }
      if (isAborted(signal)) throw interruption()
      throw new FilterError('PROCESS_FAILED', 'The LAS worker exited before publishing a result.')
    } finally {
      if (!this.unknownExit) await rm(directory, { recursive: true, force: true })
    }
  }

  /** Cancel and await the active subprocess before unloading. @returns Quiescence of the active call. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
