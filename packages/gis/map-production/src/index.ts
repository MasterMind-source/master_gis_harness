/** Native export of fixed and Unicode thematic maps. @module */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { registerCartographyPipeline } from './pipeline.ts'
import { ProductionRunner } from './runner.ts'
import { failure, productionOutput, productionParameters, productionTool } from './schema.ts'

export const name = 'dsh-gis-map-production'
export const inject = ['tools', 'sandboxPolicy']

/** Required local runtime, authorized roots, and resource ceilings. */
export interface Config {
  /** Absolute system Python with the PyQGIS bindings. */
  python: string
  /** Enable the unified native layout and atlas tool. */
  cartography?: boolean
  /** Canonical host registry root for SVG symbols, QML styles and QPT templates. */
  registryRoot?: string
  /** Canonical Linux directories allowed to contain Session workspaces. */
  trustedRoots: string[]
  /** Absolute QGIS installation prefix. */
  qgisPrefix: string
  /** Exact QGIS version reported by the worker. */
  qgisVersion: string
  /** Per-input byte limit, at most 512 MiB. */
  maxFileBytes: number
  /** Reserved overlay configuration key, from 1 through 1000. */
  maxZones: number
  /** Byte limit for the unified bundle and each legacy PNG or receipt, at most 16 MiB. */
  maxOutputBytes: number
  /** Additional worker address space in bytes, from 1 to 4 GiB. */
  memoryBytes: number
  /** Wall-clock limit in milliseconds, up to 180000. */
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  cartography: z.boolean(),
  registryRoot: z.string(),
  trustedRoots: z.array(z.string()).required(),
  qgisPrefix: z.string().required(),
  qgisVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxZones: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/**
 * @param ctx - Native tool providers.
 * @param config - Backend and workspace policy.
 * @returns Completion of tool registration, including the pipeline when enabled.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new ProductionRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => () => runner.dispose())
  if (config.cartography) await registerCartographyPipeline(ctx, config)
  ctx.effect(() => {
    const stop = ctx.tools.register(withComposite(ctx, defineTool({
      name: productionTool,
      description: 'Render a projected metre GeoTIFF and local JSON style to PNG. v2 adds a Unicode legend, coordinate grid, north arrow, scale bar and optional gray QA mask.',
      parameters: productionParameters,
      output: {
        schema: productionOutput,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd) throw failure('WORKSPACE', 'A Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
          throw failure('PERMISSION', 'The Session needs write access to export a PNG')
        }
        return runner.execute(args, cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
      },
    }), import.meta.url,
    'Two WGS84 .gpkg or .geojson epochs to .html interactive printable atlas. options {columns, rows, titles:[before,after]}.', {
      python: config.python, trustedRoots: config.trustedRoots, maxFileBytes: config.maxFileBytes,
      maxOutputBytes: config.maxOutputBytes, memoryBytes: config.memoryBytes, timeoutMs: config.timeoutMs,
      maxFeatures: config.maxZones,
    }))
    return stop
  })
}
