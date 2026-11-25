/** Native reference-grid preparation and explicit GDAL warp. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { GridRunner } from './runner.ts'
import { pairParameters, warpParameters, outputSpec } from './schema.ts'
export const name = 'dsh-gis-raster-grid'
export const inject = ['subprocess', 'tools']
/** Explicit host runtime, authorization, budgets and comparison tolerance. */
export interface Config {
  python: string
  trustedRoots: string[]
  maxFileBytes: number
  maxCells: number
  maxBands: number
  maxTempBytes: number
  memoryBytes: number
  warpMemoryBytes: number
  timeoutMs: number
  gridTolerancePixels: number
}
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(), maxBands: z.number().required(),
  maxTempBytes: z.number().required(), memoryBytes: z.number().required(), warpMemoryBytes: z.number().required(),
  timeoutMs: z.number().required(), gridTolerancePixels: z.number().required(),
})
/** @param ctx - native tools and local subprocess provider. @param config - explicit deployment settings. */
export function apply(ctx: Context, config: Config): void {
  const runner = new GridRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)), fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')))
  ctx.effect(() => {
    const prepare = ctx.tools.register(defineTool({
      name: 'raster.prepare_pair',
      description: 'Check or prepare a raster pair on the reference grid. Requires same CRS, full reference coverage and compatible scalar bands/NoData. Aligned inputs create receipts without copying imagery. Grid alignment does not establish content registration or scientific comparability.',
      parameters: pairParameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (Object.keys(args).some(k => !(k in pairParameters))) throw Object.assign(new Error('CONTRACT: Unexpected pair parameter'), { code: 'CONTRACT' })
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return runner.execute({ ...args, tool: 'raster.prepare_pair' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
      },
    }))
    const warp = ctx.tools.register(defineTool({
      name: 'raster.warp_to_grid',
      description: 'Clip, reproject, resample and align a scalar raster to an exact reference template. Writes a new GeoTIFF directory with grid readback, validity counts and hashes. North-up grids only; explicit masks unsupported. Science and content registration remain unverified.',
      parameters: warpParameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (Object.keys(args).some(k => !(k in warpParameters))) throw Object.assign(new Error('CONTRACT: Unexpected warp parameter'), { code: 'CONTRACT' })
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return runner.execute({ ...args, tool: 'raster.warp_to_grid' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
      },
    }))
    return async () => { prepare(); warp(); await runner.dispose() }
  })
}
