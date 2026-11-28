/** Finite block algebra on inspected, already aligned raster bands. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { AlgebraRunner } from './runner.ts'
import { algebraParameters, reclassParameters, outputSpec, type AlgebraRequest, type ReclassRequest } from './schema.ts'
export const name = 'dsh-gis-raster-algebra'
export const inject = ['subprocess', 'tools']
/** Explicit host authorization and finite process, input and staging budgets. */
export interface Config {
  /** Absolute Python interpreter used by the isolated GDAL worker. */
  python: string
  /** Canonical workspace roots that the worker may read and write. */
  trustedRoots: string[]
  /** Maximum size of each input raster in bytes. */
  maxFileBytes: number
  /** Maximum number of raster cells processed by one call. */
  maxCells: number
  /** Virtual address-space budget for the cold GDAL worker. */
  memoryBytes: number
  /** Maximum private staging bytes used before atomic publication. */
  maxTempBytes: number
  /** Maximum wall-clock time for one worker call in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(), memoryBytes: z.number().required(),
  maxTempBytes: z.number().required(), timeoutMs: z.number().required(),
})
/** @param ctx - existing native services. @param config - authorized interpreter, roots and budgets. */
export function apply(ctx: Context, config: Config): void {
  const runner = new AlgebraRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)), fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')))
  ctx.effect(() => {
    const a = ctx.tools.register(defineTool({
      name: 'raster.algebra',
      description: 'Calculate a finite pixel expression on already aligned GeoTIFF bands and publish a new image directory with verified counts and hashes. Use raster.inspect to inspect inputs and raster.prepare_pair separately to align grids. Scientific suitability remains unverified.',
      parameters: algebraParameters,
      output: { schema: outputSpec, render: (_args: InferArgs<typeof algebraParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args: InferArgs<typeof algebraParameters>, exec: ToolRunContext) {
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return runner.execute({ ...args, tool: 'raster.algebra' } as AlgebraRequest, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
      },
    }))
    const r = ctx.tools.register(defineTool({
      name: 'raster.mask_reclass',
      description: 'Classify finite half-open value ranges under an explicit true/false/unknown mask on an aligned GeoTIFF grid. Publish a new image directory with class counts and hashes; mask truth and classification accuracy remain unverified.',
      parameters: reclassParameters,
      output: { schema: outputSpec, render: (_args: InferArgs<typeof reclassParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args: InferArgs<typeof reclassParameters>, exec: ToolRunContext) {
        if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
        return runner.execute({ ...args, tool: 'raster.mask_reclass' } as ReclassRequest, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
      },
    }))
    return async () => { a(); r(); await runner.dispose() }
  })
}
