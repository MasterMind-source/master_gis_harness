/** Finite block algebra on inspected, already aligned raster bands. @module */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { AlgebraRunner } from './runner.ts'
import { algebraParameters, reclassParameters, outputSpec } from './schema.ts'
export const name = 'dsh-gis-raster-algebra'
export const inject = ['tools']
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
  /** Optional physical memory tier for sandbox admission. */
  memoryTierGiB?: NonNullable<SandboxSpec['memoryTierGiB']> | null
  /** Optional aggregate sandbox scratch quota in bytes. */
  stagingBytes?: number | null
  /** Maximum private staging bytes used before atomic publication. */
  maxTempBytes: number
  /** Maximum wall-clock time for one worker call in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  memoryTierGiB: z.union([z.const(1), z.const(2), z.const(4)]),
  stagingBytes: z.number().min(1),
  python: z.string().required(), trustedRoots: z.array(z.string()).required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(), memoryBytes: z.number().required(),
  maxTempBytes: z.number().required(), timeoutMs: z.number().required(),
})
/** @param ctx - existing native services. @param config - authorized interpreter, roots and budgets. */
export function apply(ctx: Context, config: Config): void {
  const runner = new AlgebraRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)), fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')))
  ctx.effect(() => () => runner.dispose())
  ctx.effect(() => ctx.tools.register(withComposite(ctx, defineTool({
    name: 'raster.algebra',
    description: 'Calculate a finite pixel expression on already aligned GeoTIFF bands and publish a new image directory with verified counts and hashes. Use per_input_validity to classify missing samples within an optional domain mask. Scientific suitability remains unverified.',
    parameters: algebraParameters,
    output: { schema: outputSpec, render: (_args: InferArgs<typeof algebraParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: InferArgs<typeof algebraParameters>, exec: ToolRunContext) {
      if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
      return runner.execute({ ...args, tool: 'raster.algebra' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
    },
  }), import.meta.url,
  'Aligned GeoTIFF criteria to .tif. options {weights:[...], costs:[boolean,...]} for min-max normalized weighted MCDA.', {
    python: config.python, trustedRoots: config.trustedRoots, maxFileBytes: config.maxFileBytes,
    maxCells: config.maxCells, memoryBytes: config.memoryBytes, timeoutMs: config.timeoutMs, maxOutputBytes: config.maxTempBytes,
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'raster.mask_reclass',
    description: 'Classify finite half-open value ranges under an explicit true/false/unknown mask on an aligned GeoTIFF grid. Publish a new image directory with class counts and hashes; mask truth and classification accuracy remain unverified.',
    parameters: reclassParameters,
    output: { schema: outputSpec, render: (_args: InferArgs<typeof reclassParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: InferArgs<typeof reclassParameters>, exec: ToolRunContext) {
      if (!exec.agent?.session.header.cwd) throw Object.assign(new Error('WORKSPACE: Session cwd is required'), { code: 'WORKSPACE' })
      return runner.execute({ ...args, tool: 'raster.mask_reclass' }, exec.agent.session.header.cwd, exec.signal, { sessionId: exec.agent.session.id, callId: exec.callId })
    },
  })))
}
