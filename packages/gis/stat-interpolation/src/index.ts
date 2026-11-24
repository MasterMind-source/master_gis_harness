/** Native point-observation IDW plugin, backed only by the Host-managed GDAL worker. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { parameters } from './schema.ts'
import { InterpolationRunner } from './runner.ts'
export const name = 'dsh-gis-stat-interpolation'
export const inject = ['tools','subprocess','workspaceFiles','sandboxPolicy']
export interface Config {
  python: string
  trustedRoots: string[]
  maxFileBytes: number
  maxSamples: number
  maxCells: number
  maxHullChecks: number
  maxOutputBytes: number
  memoryBytes: number
  timeoutMs: number
}
export const Config: z<Config> = z.object({ python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxSamples: z.number().required(), maxCells: z.number().required(),
  maxHullChecks: z.number().required(), maxOutputBytes: z.number().required(), memoryBytes: z.number().required(),
  timeoutMs: z.number().required() })

/** Mounts one native Tool; Cordis owns its registration and worker lifecycle. */
export function apply(ctx: Context, config: Config): void {
  const runner = new InterpolationRunner(ctx, config)
  ctx.effect(() => {
    const tool = defineTool({
      name: 'spatial.interpolate',
      description: 'Create an exploratory GDAL gdal_grid:invdistnn Float64 GeoTIFF from a named 2-D point layer. Requires exact projected CRS and declared measurement unit, duplicate/missing-value rules, bounded square grid and explicit IDW settings. Predicts only inside the sample convex hull. Writes prediction.tif and hash/QC, deterministic spatial-block CV, and limitations receipts into a new Session directory. Does not certify scientific or regulatory use.',
      parameters,
      output: { schema: { type:'object', additionalProperties:false, properties: {
        status:{ type:'string',const:'exploratory',required:true }, backend:{ type:'string',const:'gdal_grid:invdistnn',required:true }, backendVersion:{ type:'string',required:true }, runId:{ type:'string',required:true },
        prediction:{ type:'string',required:true }, summary:{ type:'string',required:true }, validation:{ type:'string',required:true }, manifest:{ type:'string',required:true },
        manifestSha256:{ type:'string',required:true }, sourceSha256:{ type:'string',required:true }, validCells:{ type:'integer',required:true }, coverage:{ type:'number',required:true },
      } }, render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
      async execute(args: InferArgs<typeof parameters>, exec: ToolRunContext) {
        if (Object.keys(args).length !== Object.keys(parameters).length || Object.keys(args).some(key => !(key in parameters)))
          throw Object.assign(new Error('INTERPOLATION_CONTRACT: Unsupported request property'), { code: 'CONTRACT' })
        return runner.execute(args as Record<string, unknown>, exec) as Promise<{
          status: 'exploratory'
          backend: 'gdal_grid:invdistnn'
          backendVersion: string
          runId: string
          prediction: string
          summary: string
          validation: string
          manifest: string
          manifestSha256: string
          sourceSha256: string
          validCells: number
          coverage: number
        }>
      },
    })
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
