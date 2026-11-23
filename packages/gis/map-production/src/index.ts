/** Native fixed-template export of local zonal statistics. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { ProductionRunner } from './runner.ts'
import { failure, productionOutput, productionParameters, productionTool } from './schema.ts'

export const name = 'dsh-gis-map-production'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']

/** Required local runtime, authorized roots, and resource ceilings. */
export interface Config {
  python: string
  trustedRoots: string[]
  qgisPrefix: string
  qgisVersion: string
  maxFileBytes: number
  maxZones: number
  maxOutputBytes: number
  memoryBytes: number
  timeoutMs: number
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
})

/** @param ctx - native tool providers. @param config - backend and workspace policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new ProductionRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: productionTool,
      description: 'Produce a fixed thematic PNG from a local GeoTIFF, optional GeoPackage overlay and explicit visual style. Adds a legend, metric scale bar and EPSG label without changing source data.',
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
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
