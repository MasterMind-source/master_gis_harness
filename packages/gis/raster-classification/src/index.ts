/** Native file-based interval classification and GDAL connected-region labels. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { ClassificationRunner } from './runner.ts'
import { parameters, outputSpec } from './schema.ts'
export const name = 'dsh-gis-raster-classification'
export const inject = ['subprocess', 'tools']
/** Explicit deployment authorization, interpreter and finite execution budgets. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Cell limit for connected regions and for intervals without an explicit override. */
  maxCells: number
  /** Optional interval-only cell limit, at most 8,000,000. */
  maxIntervalCells?: number
  /** Maximum regions allowed by the deployment. */
  maxRegions: number
  /** Maximum temp bytes allowed by the deployment. */
  maxTempBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(),
  maxIntervalCells: z.number(), maxRegions: z.number().required(),
  maxTempBytes: z.number().required(), memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})
/** @param ctx - native tools and local subprocess provider. @param config - explicit trusted roots and budgets. */
export function apply(ctx: Context, config: Config): void {
  const runner = new ClassificationRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: 'raster.classify_regions',
      description: 'Classify one scalar GeoTIFF band into bounded interval codes, or label equal-valued 4/8-connected class regions. Writes a new grid-preserving GeoTIFF and returns hashes, counts and readback QC. Region IDs carry no land-cover meaning; all results are exploratory.',
      parameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (Object.keys(args).some(k => !(k in parameters))) throw Object.assign(new Error('SCHEMA_INVALID: Unexpected classification parameter'), { code: 'SCHEMA_INVALID' })
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return runner.execute(args, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
      },
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
