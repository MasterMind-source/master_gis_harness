/** Optional GIS plugin with a managed local backend. @module */
import type { Context } from '@deepseek-ai/cordis'
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'gis-ext-qgis-processing'
export const inject = ['tools', 'sandboxPolicy']
const tool = 'gis_ext_qgis_processing.run'

/** Host deployment settings for this plugin. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Python executable for the configured worker. */
  python: string
  /** Optional legacy spelling for the system bubblewrap path. */
  bubblewrap?: string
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
  bubblewrap: z.string(),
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
  if (!isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot
    || (config.bubblewrap !== undefined && config.bubblewrap !== '/usr/bin/bwrap')
    || !/^\/usr\/bin\/qgis_process(?:-bin)?$/.test(config.executable)
    || config.workspaceRoot === '/' || !/^[0-9a-f]{64}$/.test(config.executableSha256)
    || !/^[A-Za-z0-9.-]{1,80}$/.test(config.backendVersion)) {
    throw failure('BACKEND_UNAVAILABLE', 'Configure a canonical workspace and image paths and an approved backend version and SHA-256')
  }
  const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
  const lifetime = new AbortController()
  let current: Promise<unknown> | undefined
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
        if (current || lifetime.signal.aborted) throw failure('BACKEND_UNAVAILABLE', 'Wait for the worker or inspect an unconfirmed exit')
        const deadline = AbortSignal.timeout(timeoutMs)
        const signal = AbortSignal.any([exec.signal, lifetime.signal, deadline])
        const run = async () => {
          if (![args.input, args.output].every(path => /\.gpkg$/i.test(path))) {
            throw failure('FORMAT_UNSUPPORTED', 'Use GeoPackage paths')
          }
          const maxBytes = 16 * 2 ** 20
          try {
            return await withSandbox({
              root, worker, python: config.python, inputs: [{ path: args.input, name: 'source.gpkg', maxBytes }],
              inputBytes: 2 * maxBytes, outputBytes: maxBytes, stdoutBytes: 65536,
              destination: { path: args.output, directory: false, files: ['result.gpkg'] },
            }, signal, async (job) => {
              const reply = await job.run({ args, executable: config.executable, executableSha256: config.executableSha256,
                version: config.backendVersion, sessionId: session.id, callId: exec.callId })
              const result: unknown = JSON.parse(reply.stdout)
              if (result && typeof result === 'object' && 'status' in result && result.status === 'error'
                && 'code' in result && typeof result.code === 'string' && 'message' in result
                && /^[A-Z_]{1,40}$/.test(result.code) && typeof result.message === 'string') {
                throw failure(result.code, result.message.slice(0, 256))
              }
              if (!result || Array.isArray(result) || typeof result !== 'object') {
                throw failure('BACKEND_ERROR', 'Worker returned an invalid receipt')
              }
              const receipt = result as Record<string, JsonField>
              const source = job.inputs['source.gpkg']
              const artifact = reply.outputs['result.gpkg']
              const { input, output, qc } = receipt
              if (!source || !artifact || !input || typeof input !== 'object' || !('sha256' in input) || input.sha256 !== source.sha256
                || !output || typeof output !== 'object' || !('sha256' in output) || output.sha256 !== artifact.sha256
                || !qc || typeof qc !== 'object' || !('status' in qc) || qc.status !== 'PASS' || receipt.success !== true) {
                throw failure('BACKEND_ERROR', 'Missing verified centroid output')
              }
              input.sha256 = source.sourceSha256
              return receipt
            })
          } catch (error) {
            if (error instanceof SandboxError && ['CLEANUP_FAILED', 'OUTCOME_UNKNOWN', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
            if (signal.aborted) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Processing stopped before publication')
            throw error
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
