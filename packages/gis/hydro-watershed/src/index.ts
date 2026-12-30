/** Native D8 watershed extraction tool. @module */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'

import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { WatershedRunner } from './runner.ts'
import { failure, outputSchema, parameters, watershedTool } from './schema.ts'

export const name = 'dsh-gis-hydro-watershed'
export const inject = ['tools', 'sandboxPolicy']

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
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  gdalVersion: z.string().required(), pyshedsVersion: z.string().required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(),
  maxOutputBytes: z.number().required(), memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})

/** @param ctx - native tool and worker providers. @param config - backend and Session policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new WatershedRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(withComposite(ctx, defineTool({
      name: watershedTool,
      description: 'Extract an upstream D8 watershed from a verified hydro-flow bundle, snap the outlet within a bounded distance, and publish a GeoPackage with basin, outlet and network layers.',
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
          throw failure('PERMISSION', 'The Session needs write access to publish the watershed bundle')
        }
        return runner.execute({ tool: watershedTool, args }, cwd, exec.signal, {
          sessionId: session.id, callId: exec.callId,
        })
      },
    }), import.meta.url,
    'For one DEM in metres send only composite.inputs [DEM], composite.output "runs/basin.tif" and composite.options {row,column,waterLevelM} with a zero-based outlet. Omit output_dir and all flow-bundle fields. Outputs D8 direction, accumulation, basin and connected static depth.', config))
    return async () => { stop(); await runner.dispose() }
  })
}
