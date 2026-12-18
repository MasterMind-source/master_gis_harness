/** Native PySheds D8 terrainflow tool. @module */
import { emitReceiptV2, receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { HydroRunner } from './runner.ts'
import { failure, outputSchema, parameters, hydroTool } from './schema.ts'

export const name = 'dsh-gis-hydro-terrainflow'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']

/** Required runtime, authorized workspace roots and resource ceilings. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Required pysheds version. */
  pyshedsVersion: string
  /** Elevation tolerance for flat terrain in metres. */
  flatEpsilonMetres: number
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  trustedRoots: z.array(z.string()).required(),
  gdalVersion: z.string().required(),
  pyshedsVersion: z.string().required(),
  flatEpsilonMetres: z.number().min(1e-8).max(1e-5).default(1e-5),
  maxFileBytes: z.number().required(),
  maxCells: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/** @param ctx - native tool and worker providers. @param config - backend and Session workspace policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new HydroRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: hydroTool,
      description: 'Create a complete D8 bundle from a metre DEM. Includes filled and conditioned elevations, flow directions, upstream counts including the current cell, boundary flags and manifest.',
      parameters,
      output: {
        schema: { ...outputSchema, properties: { ...outputSchema.properties, ...receiptV2Fields } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent.id) throw failure('WORKSPACE', 'An authenticated Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
          throw failure('PERMISSION', 'The Session needs write access to publish the D8 bundle')
        }
        return emitReceiptV2(await runner.execute({ tool: hydroTool, args }, cwd, exec.signal, {
          sessionId: session.id, callId: exec.callId,
        }))
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
