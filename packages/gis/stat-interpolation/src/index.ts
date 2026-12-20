/** Native point-observation IDW plugin, backed only by the Host-managed GDAL worker. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import type { MemoryTierGiB } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { outputSpec, parameters } from './schema.ts'
import { InterpolationRunner } from './runner.ts'
export const name = 'dsh-gis-stat-interpolation'
export const inject = ['tools', 'workspaceFiles', 'sandboxPolicy']
/** Host deployment settings for this plugin. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum samples allowed by the deployment. */
  maxSamples: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum hull checks allowed by the deployment. */
  maxHullChecks: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Optional sandbox memory tier in GiB. */
  memoryTierGiB?: MemoryTierGiB | null
  /** Optional sandbox staging limit in bytes. */
  stagingBytes?: number | null
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({ python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxSamples: z.number().required(), maxCells: z.number().required(),
  maxHullChecks: z.number().required(), maxOutputBytes: z.number().required(), memoryBytes: z.number().required(),
  memoryTierGiB: z.union([z.const(1), z.const(2), z.const(4)]),
  stagingBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  timeoutMs: z.number().required() })

/** Mounts one native Tool; Cordis owns its registration and worker lifecycle. */
export function apply(ctx: Context, config: Config): void {
  const runner = new InterpolationRunner(ctx, config)
  ctx.effect(() => {
    const tool = defineTool({
      name: 'spatial.interpolate',
      description: 'Create an exploratory GDAL gdal_grid:invdistnn Float64 GeoTIFF from a projected 2-D point layer. '
        + 'Predicts inside the sample convex hull. Writes prediction.tif, validation.json and QC files. '
        + 'Report cv.metrics and cv.per_fold in cv.unit. Bias is prediction minus observation. '
        + 'RMSE, MAE and bias use predicted holdouts only, with null errors for empty predictions. '
        + 'For approved kriging or other interpolation operators, call gis_extension_run_operator with capability_tag stat.interpolation. '
        + 'Coverage is predicted_count / test_count. Grid counts are validCells / totalCells. No scientific certification.',
      parameters,
      output: outputSpec,
      async execute(args: InferArgs<typeof parameters>, exec: ToolRunContext) {
        if (Object.keys(args).length !== Object.keys(parameters).length || Object.keys(args).some(key => !(key in parameters)))
          throw Object.assign(new Error('INTERPOLATION_CONTRACT: Unsupported request property'), { code: 'CONTRACT' })
        return runner.execute(args, exec)
      },
    })
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
