/** Native GeoTIFF point samples, band distributions and exact zonal statistics. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { StatisticsRunner } from './runner.ts'
import { bandOutput, bandParameters, bandTool, failure, sampleOutput, sampleParameters, sampleTool, zonalOutput, zonalParameters, zonalTool } from './schema.ts'
import type { Request } from './schema.ts'

/** Cordis plugin name. */
export const name = 'dsh-gis-raster-statistics'
/** Native registration and local subprocess services. */
export const inject = ['tools', 'subprocess', 'sandboxPolicy']

/** Explicit deployment authorization and budgets; all settings are required. */
export interface Config {
  /** Absolute Linux interpreter path with GDAL and NumPy. */
  python: string
  /** Canonical directories containing authorized Session workspaces. */
  trustedRoots: string[]
  /** Maximum bytes per source file. */
  maxFileBytes: number
  /** Maximum raster pixels times selected bands. */
  maxCells: number
  /** Maximum polygon features per zonal request. */
  maxZones: number
  /** Maximum zone candidate or point comparisons across selected bands. */
  maxComparisons: number
  /** Maximum bytes each for the JSON artifact and receipt. */
  maxOutputBytes: number
  /** Additional virtual memory permitted after native imports, in bytes. */
  memoryBytes: number
  /** Worker deadline in milliseconds. */
  timeoutMs: number
}

/** Config schema consumed by Cordis when enabling the plugin. */
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(), maxFileBytes: z.number().required(),
  maxCells: z.number().required(), maxZones: z.number().required(), maxComparisons: z.number().required(),
  maxOutputBytes: z.number().required(), memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})

/**
 * Register the tools together and cancel outstanding work on disposal.
 * @param ctx - Cordis context owning the tool registrations.
 * @param config - Trusted roots, backend and resource limits.
 */
export function apply(ctx: Context, config: Config): void {
  const runner = new StatisticsRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  const execute = (request: Request, exec: ToolRunContext) => {
    const session = exec.agent?.session
    const cwd = session?.header.cwd
    if (!session || !cwd) throw failure('WORKSPACE', 'A Session workspace is required')
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
      throw failure('PERMISSION', 'The Session needs write access to publish a local report')
    }
    return runner.execute(request, cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
  }
  ctx.effect(() => {
    const removers: (() => void)[] = []
    const unregister = () => { for (const remove of removers.reverse()) remove() }
    try {
      removers.push(ctx.tools.register(defineTool({
        name: bandTool,
        description: 'Summarize stored GeoTIFF band values, optionally using an aligned pixel-center mask and exact distribution statistics. Writes a new JSON report.',
        parameters: bandParameters,
        output: { schema: bandOutput, render: (_args: InferArgs<typeof bandParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: InferArgs<typeof bandParameters>, exec: ToolRunContext) {
          const result = await execute({ tool: bandTool, args }, exec)
          if (result.tool !== bandTool) throw failure('CONTRACT', 'Expected band statistics')
          return result
        },
      })))
      removers.push(ctx.tools.register(defineTool({
        name: zonalTool,
        description: 'Summarize valid raster pixels by exact polygon coverage and write a new JSON report. Areas are in square metres; sums and means are coverage-weighted. Does not reproject or resample inputs.',
        parameters: zonalParameters,
        output: { schema: zonalOutput, render: (_args: InferArgs<typeof zonalParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: InferArgs<typeof zonalParameters>, exec: ToolRunContext) {
          const result = await execute({ tool: zonalTool, args }, exec)
          if (result.tool !== zonalTool) throw failure('CONTRACT', 'Expected zonal statistics')
          return result
        },
      })))
      removers.push(ctx.tools.register(defineTool({
        name: sampleTool,
        description: 'Sample selected GeoTIFF bands at longitude/latitude points from a local table. Writes raster-samples/1 JSON in source order and returns counts and file hashes only.',
        parameters: sampleParameters,
        output: { schema: sampleOutput, render: (_args: InferArgs<typeof sampleParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: InferArgs<typeof sampleParameters>, exec: ToolRunContext) {
          const result = await execute({ tool: sampleTool, args }, exec)
          if (result.tool !== sampleTool) throw failure('CONTRACT', 'Expected point sampling summary')
          return result
        },
      })))
      return async () => { unregister(); await runner.dispose() }
    } catch (error) {
      unregister()
      throw error
    }
  })
}
