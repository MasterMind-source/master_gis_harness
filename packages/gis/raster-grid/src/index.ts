/** Native reference-grid preparation and GDAL warp and polygon clipping. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { GridRunner } from './runner.ts'
import { clipOutput, clipParameters, pairParameters, warpParameters, outputSpec } from './schema.ts'
export const name = 'dsh-gis-raster-grid'
export const inject = ['tools']
/** Explicit host runtime, authorization, budgets and comparison tolerance. */
export interface Config {
  /** Absolute path to the GDAL interpreter. */
  python: string
  /** Canonical authorized directories within which Session files may be accessed. */
  trustedRoots: string[]
  /** Byte limit per raster or vector file. */
  maxFileBytes: number
  /** Maximum width times height times band count. */
  maxCells: number
  /** Maximum source band count. */
  maxBands: number
  /** Combined snapshot and output staging budget in bytes. */
  maxTempBytes: number
  /** Worker address space limit in bytes. */
  memoryBytes: number
  /** Optional physical memory tier for sandbox admission. */
  memoryTierGiB?: NonNullable<SandboxSpec['memoryTierGiB']> | null
  /** Optional aggregate sandbox scratch quota in bytes. */
  stagingBytes?: number | null
  /** GDAL warp buffer budget in bytes. */
  warpMemoryBytes: number
  /** Worker deadline in milliseconds. */
  timeoutMs: number
  /** Maximum grid comparison error in pixels. */
  gridTolerancePixels: number
}
export const Config: z<Config> = z.object({
  memoryTierGiB: z.union([z.const(1), z.const(2), z.const(4)]),
  stagingBytes: z.number().min(1),
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(), maxBands: z.number().required(),
  maxTempBytes: z.number().required(), memoryBytes: z.number().required(), warpMemoryBytes: z.number().required(),
  timeoutMs: z.number().required(), gridTolerancePixels: z.number().required(),
})
/** @param ctx - Native DSH services required by the adapter. @param config - explicit deployment settings. */
export function apply(ctx: Context, config: Config): void {
  const runner = new GridRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)), fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')))
  ctx.effect(() => () => runner.dispose())
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'raster.prepare_pair',
    description: 'Check or prepare a raster pair on the reference grid. Requires same CRS, full reference coverage and compatible scalar bands/NoData. Aligned inputs create receipts without copying imagery. Grid alignment does not establish content registration or scientific comparability.',
    parameters: pairParameters,
    output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (Object.keys(args).some(k => !(k in pairParameters))) throw Object.assign(new Error('CONTRACT: Unexpected pair parameter'), { code: 'CONTRACT' })
      if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
      return runner.execute({ ...args, tool: 'raster.prepare_pair' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'raster.warp_to_grid',
    description: 'Clip, reproject, resample and align a scalar raster to an exact reference template. Writes a new GeoTIFF directory with grid readback, validity counts and hashes. North-up grids only; explicit masks unsupported. Science and content registration remain unverified.',
    parameters: warpParameters,
    output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (Object.keys(args).some(k => !(k in warpParameters))) throw Object.assign(new Error('CONTRACT: Unexpected warp parameter'), { code: 'CONTRACT' })
      if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
      return runner.execute({ ...args, tool: 'raster.warp_to_grid' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'raster.clip_by_polygon',
    description: 'Clip all raster bands by same-CRS polygon pixel centers without resampling. Keep the source grid by default. Geometry includes missing pixels, while image validity excludes them.',
    parameters: clipParameters,
    output: { schema: clipOutput, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (Object.keys(args).some(k => !Object.hasOwn(clipParameters, k))) throw Object.assign(new Error('CONTRACT: Unexpected clip parameter'), { code: 'CONTRACT' })
      const session = exec.agent?.session
      if (!session?.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
      return runner.execute({ ...args, tool: 'raster.clip_by_polygon' }, session.header.cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
    },
  })))
}
