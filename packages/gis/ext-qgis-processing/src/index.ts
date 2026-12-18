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

export const name = 'gis-ext-qgis-processing'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']
const tool = 'gis_ext_qgis_processing.run'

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

interface RoutePolicy {
  revision(sessionId: string, name: string): number | null | undefined
  execute<T>(sessionId: string, name: string, revision: number, args: unknown, token: string, call: () => Promise<T>): Promise<T>
}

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
      description: 'Create one QGIS centroid per valid projected polygon feature in a new GeoPackage. The centroid can lie outside the polygon.',
      parameters: {
        algorithmId: { type: 'string', const: 'native:centroids', required: true },
        input: { type: 'string', required: true, description: 'Session-relative projected GeoPackage' },
        layer: { type: 'string', required: true, description: 'Explicit polygon layer' },
        allParts: { type: 'boolean', const: false, required: true },
        output: { type: 'string', required: true, description: 'New Session-relative GeoPackage' },
      },
      output: { schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const root = session?.header.cwd
        if (!session || exec.agent.id !== session.id || root !== config.workspaceRoot) {
          throw failure('PATH_DENIED', 'An authenticated Session in the configured workspace is required')
        }
        const route = ctx.get('gisRoutePolicy') as RoutePolicy | undefined
        const revision = route?.revision(session.id, tool)
        if (revision === null) throw failure('ROUTE_DENIED', 'QGIS task route denied native execution')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.workspaceRoot !== root || policy.mode === 'read-only' || await realpath(root) !== root) {
          throw failure('PATH_DENIED', 'Session policy does not cover the canonical workspace')
        }
        if (Object.keys(args).length !== 5) throw failure('INVALID_ARGUMENT', 'Only the five declared centroids parameters are allowed')
        const timeoutMs = 30_000
        if (current || exitUnknown || lifetime.signal.aborted) throw failure('BACKEND_UNAVAILABLE', 'Wait for the worker or inspect an unconfirmed exit')
        const deadline = AbortSignal.timeout(timeoutMs)
        const signal = AbortSignal.any([exec.signal, lifetime.signal, deadline])
        const run = async () => {
          const privateDir = await mkdtemp(join(tmpdir(), 'gis-ext-qgis-processing-'))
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
                '--bind', root, root,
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
            if (isAborted(signal)) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Worker stopped. Check the output name before retrying')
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
        }
        const pending = route && revision !== undefined
          ? route.execute(session.id, tool, revision, args, exec.callId, run)
          : run()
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
