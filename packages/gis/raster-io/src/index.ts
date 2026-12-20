/** Native bounded read-only raster inspection through managed system GDAL. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { Inspector } from './runner.ts'
import { parameters, outputSpec } from './schema.ts'
export const name = 'dsh-gis-raster-io'
export const inject = ['tools']
/** Host-owned interpreter, roots and finite budgets. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Optional physical memory tier for sandbox admission. */
  memoryTierGiB?: NonNullable<SandboxSpec['memoryTierGiB']> | null
  /** Optional aggregate sandbox scratch quota in bytes. */
  stagingBytes?: number | null
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  memoryTierGiB: z.union([z.const(1), z.const(2), z.const(4)]),
  stagingBytes: z.number().min(1),
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(),
  memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})
/** @param ctx - Native DSH services required by the adapter. @param config - explicit host authorization and budgets. */
export function apply(ctx: Context, config: Config): void {
  const inspector = new Inspector(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)), fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')))
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: 'raster.inspect',
      description: 'Inspect ENVI or GeoTIFF dimensions, bands, NoData, CRS, affine bounds and input hashes without changing the source. Probes one pixel per band; full-raster integrity and scientific suitability remain unverified.',
      parameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (Object.keys(args).some(key => key !== 'input')) throw Object.assign(new Error('CONTRACT: Expected only input'), { code: 'CONTRACT' })
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return inspector.inspect(args.input, exec.agent.session.header.cwd, exec.signal)
      },
    }))
    return async () => { unregister(); await inspector.dispose() }
  })
}
