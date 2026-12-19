/** Native fixed-template export of local zonal statistics. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { registerPrintTool } from './print-tool.ts'
import { LayoutRunner } from './runner.ts'
import { failure, layoutOutput, layoutParameters, layoutTool } from './schema.ts'

export { layoutLayerSchema, layoutSpecSchema } from './layout-spec.ts'
export type { LayoutLayer, LayoutSpec } from './layout-spec.ts'

export const name = 'dsh-gis-map-layout'
export const inject = ['tools', 'sandboxPolicy']

/** Required local runtime, authorized roots, and resource ceilings. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** Prefix of the approved QGIS installation. */
  qgisPrefix: string
  /** Required qgis version. */
  qgisVersion: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum zones allowed by the deployment. */
  maxZones: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Register the multi-frame PNG and QPT tool. */
  cartography?: boolean
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  trustedRoots: z.array(z.string()).required(),
  qgisPrefix: z.string().required(),
  qgisVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxZones: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
  cartography: z.boolean(),
})

/** @param ctx - native tool providers. @param config - backend and workspace policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new LayoutRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  if (config.cartography) registerPrintTool(ctx, config)
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: layoutTool,
      description: 'Render a zonal mean as a fixed PNG with a legend, metric scale bar and EPSG label. Uses the original GeoPackage and its raster.zonal_statistics report; an optional local JSON style controls visual classes.',
      parameters: layoutParameters,
      output: {
        schema: layoutOutput,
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
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
