/** Optional GIS plugin with a managed local backend. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { realpath, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'gis-photo-camera'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']
const tool = 'photo.camera.inspect'

/** Host deployment settings for this plugin. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Python executable for the configured worker. */
  python: string
  /** Bubblewrap executable used for process isolation. */
  bubblewrap: string
  /** Path to the approved executable. */
  executable: string
  /** Expected SHA-256 digest of the executable. */
  executableSha256: string
  /** Required backend version. */
  backendVersion: string
}

export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  python: z.string().required(),
  bubblewrap: z.string().required(),
  executable: z.string().required(),
  executableSha256: z.string().required(),
  backendVersion: z.string().required(),
})

type JsonField = string | number | boolean | null | JsonField[] | { [key: string]: JsonField }

function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Register the scoped tool and wait for its managed process to exit on disposal. */
export function apply(ctx: Context, config: Config): void {
  if (process.platform !== 'linux' || [config.workspaceRoot, config.python, config.bubblewrap, config.executable]
    .some(path => !isAbsolute(path) || resolve(path) !== path || path.includes('\0'))
    || config.workspaceRoot === '/' || !/^[0-9a-f]{64}$/.test(config.executableSha256)
    || !/^[A-Za-z0-9.-]{1,80}$/.test(config.backendVersion)) {
    throw failure('BACKEND_UNAVAILABLE', 'Configure canonical Linux paths and an approved backend version and SHA-256')
  }
  const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
  const lifetime = new AbortController()
  let current: Promise<unknown> | undefined
  let exitUnknown = false
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Inspect JPEG camera metadata with ExifTool. Missing calibration, geographic datum and capture-time basis remain unknown.',
      parameters: {
        images: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
          path: { type: 'string', required: true, description: 'Session-relative JPEG file' },
          imageId: { type: 'string', required: true },
        } } },
        cameraModelRef: { type: 'null', required: true, description: 'This metadata-only slice requires null' },
        controlDatasetRef: { type: 'null', required: true, description: 'This metadata-only slice requires null' },
        detail: { type: 'string', enum: ['full', 'intake'],
          description: 'Use intake for camera, image dimensions, signed EXIF coordinates and source hashes. Defaults to full.' },
        limits: { type: 'object', required: true, additionalProperties: false, properties: {
          maxBytes: { type: 'integer', required: true, description: 'Total JPEG input byte limit, at most 16 MiB' },
          timeoutMs: { type: 'integer', required: true, description: 'Deadline in milliseconds, at most 30 seconds' },
        } },
      },
      output: { schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const root = session?.header.cwd
        if (!session || exec.agent.id !== session.id || root !== config.workspaceRoot) {
          throw failure('PATH_DENIED', 'An authenticated Session in the configured workspace is required')
        }
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.workspaceRoot !== root || await realpath(root) !== root) {
          throw failure('PATH_DENIED', 'Session policy does not cover the canonical workspace')
        }
        if (Object.keys(args).some(key => !['images', 'cameraModelRef', 'controlDatasetRef', 'detail', 'limits'].includes(key))
          || !args.images.length || args.images.length > 25
          || args.limits.maxBytes < 1 || args.limits.maxBytes > 16 * 2 ** 20
          || args.limits.timeoutMs < 1 || args.limits.timeoutMs > 30_000) {
          throw failure('INVALID_ARGUMENT', 'Use 1–25 JPEGs, at most 16 MiB total and a 1–30000 ms deadline')
        }
        const timeoutMs = args.limits.timeoutMs
        if (current || exitUnknown || lifetime.signal.aborted) throw failure('BACKEND_UNAVAILABLE', 'Wait for the worker or inspect an unconfirmed exit')
        const deadline = AbortSignal.timeout(timeoutMs)
        const signal = AbortSignal.any([exec.signal, lifetime.signal, deadline])
        const pending = (async () => {
          const privateDir = await mkdtemp(join(tmpdir(), 'gis-photo-camera-'))
          let clear = true
          try {
            if (isAborted(signal)) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Processing stopped before launch')
            const job = join(privateDir, 'job.json')
            await writeFile(job, JSON.stringify({ root, args, bubblewrap: config.bubblewrap, executable: config.executable,
              executableSha256: config.executableSha256, version: config.backendVersion,
              sessionId: session.id, callId: exec.callId }), { flag: 'wx', mode: 0o600 })
            if (isAborted(signal)) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Processing stopped before launch')
            const handle = ctx.subprocess.spawn({
              argv: [config.bubblewrap, '--die-with-parent', '--unshare-net', '--ro-bind', '/', '/',
                '--proc', '/proc', '--dev', '/dev', '--bind', privateDir, privateDir,
                '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
                '--setenv', 'HOME', privateDir, '--setenv', 'TMPDIR', privateDir,
                '--setenv', 'LC_ALL', 'C.UTF-8', '--', config.python, '-I', '-B', worker, job],
              cwd: privateDir, signal, graceMs: 150,
              stdio: { stdin: 'ignore', stdout: { maxBytes: 65_536 }, stderr: { maxBytes: 4096 } },
            })
            clear = false
            const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
            if (exit.status !== 'fulfilled' || !exit.value) {
              exitUnknown = true
              handle.terminate()
              throw failure('OUTCOME_UNKNOWN', 'Worker exit could not be confirmed')
            }
            clear = true
            if (isAborted(signal)) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'JPEG inspection stopped before returning a receipt')
            const collected = handle.collected.stdout?.readFrom(0)
            if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !collected || collected.lossy) {
              throw failure('BACKEND_ERROR', 'The approved worker did not return a complete receipt')
            }
            const result: unknown = JSON.parse(collected.text)
            if (result && typeof result === 'object' && 'status' in result && result.status === 'error'
              && 'code' in result && typeof result.code === 'string' && 'message' in result
              && /^[A-Z_]{1,40}$/.test(result.code) && typeof result.message === 'string') {
              throw failure(result.code, result.message.slice(0, 256))
            }
            if (!result || Array.isArray(result) || typeof result !== 'object') {
              throw failure('BACKEND_ERROR', 'Worker returned an invalid receipt')
            }
            return result as Record<string, JsonField>
          } finally {
            if (clear) await rm(privateDir, { recursive: true, force: true })
          }
        })()
        current = pending
        try { return await pending } finally { current = undefined }
      },
    }))
    return async () => {
      unregister()
      lifetime.abort()
      await current?.catch(() => {})
    }
  })
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
