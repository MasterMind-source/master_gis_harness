/** Native point-cloud surface product plugin. @module */
import { emitReceiptV2, receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { SurfaceRunner } from './runner.ts'
import { failure, outputSchema, parameters, surfaceTool } from './schema.ts'

export const name = 'dsh-gis-pointcloud-surface'
export const inject = ['subprocess', 'tools']

/** Host deployment settings for this plugin. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Path to the approved pdal executable. */
  pdalBinary: string
  /** Required pdal version. */
  pdalVersion: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const Config: Schema<Config> = Schema.object({
  python: Schema.string().required(), pdalBinary: Schema.string().required(),
  pdalVersion: Schema.string().required(), workspaceRoot: Schema.string().required(),
  maxFileBytes: Schema.number().required(), maxCells: Schema.number().required(),
  maxOutputBytes: Schema.number().required(), timeoutMs: Schema.number().required(),
})

export function apply(ctx: Context, config: Config): void {
  const runner = new SurfaceRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: surfaceTool,
      description: 'Build a fixed DSM max-grid GeoTIFF from an authorized LAS/LAZ point cloud using PDAL writers.gdal. DTM and CHM recipes are not enabled in this first slice.',
      parameters,
      output: {
        schema: { ...outputSchema, properties: { ...outputSchema.properties, ...receiptV2Fields } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session; const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent.id) throw failure('WORKSPACE', 'An authenticated Session workspace is required')
        return emitReceiptV2(await runner.execute({ tool: surfaceTool, args }, cwd, exec.signal, {
          sessionId: session.id, callId: exec.callId,
        }))
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
