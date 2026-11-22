/** Native full-band and exact zonal GeoTIFF statistics. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ToolRunContext } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { StatisticsRunner } from './runner.ts'
import { bandOutput, bandParameters, bandTool, failure, zonalOutput, zonalParameters, zonalTool } from './schema.ts'
import type { Request } from './schema.ts'

/** Cordis plugin name. */
export const name = 'dsh-gis-raster-statistics'
/** Native registration and local subprocess services. */
export const inject = ['tools', 'subprocess', 'sandboxPolicy']

/** Explicit deployment authorization and budgets; all settings are required. */
export interface Config {
  python: string
  trustedRoots: string[]
  maxFileBytes: number
  maxCells: number
  maxZones: number
  maxComparisons: number
  maxOutputBytes: number
  memoryBytes: number
  timeoutMs: number
}

/** Config schema consumed by Cordis when enabling the plugin. */
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(), maxFileBytes: z.number().required(),
  maxCells: z.number().required(), maxZones: z.number().required(), maxComparisons: z.number().required(),
  maxOutputBytes: z.number().required(), memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})

/** @param ctx - Cordis context owning both tool registrations. @param config - trusted roots, backend, and resource limits. */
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
    const band = ctx.tools.register(defineTool({
      name: bandTool,
      description: 'Count valid and invalid pixels and compute min, max, sum and mean over each selected band of a local GeoTIFF. Writes a new JSON report.',
      parameters: bandParameters,
      output: { schema: bandOutput, render: (_args: InferArgs<typeof bandParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args: InferArgs<typeof bandParameters>, exec: ToolRunContext) {
        const result = await execute({ tool: bandTool, args }, exec)
        if (result.tool !== bandTool) throw failure('CONTRACT', 'Expected band statistics')
        return result
      },
    }))
    try {
      const zonal = ctx.tools.register(defineTool({
        name: zonalTool,
        description: 'Summarize valid raster pixels by exact polygon coverage and write a new JSON report. Areas are in square metres; sums and means are coverage-weighted. Does not reproject or resample inputs.',
        parameters: zonalParameters,
        output: { schema: zonalOutput, render: (_args: InferArgs<typeof zonalParameters>, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: InferArgs<typeof zonalParameters>, exec: ToolRunContext) {
          const result = await execute({ tool: zonalTool, args }, exec)
          if (result.tool !== zonalTool) throw failure('CONTRACT', 'Expected zonal statistics')
          return result
        },
      }))
      return async () => { zonal(); band(); await runner.dispose() }
    } catch (error) {
      band()
      throw error
    }
  })
}
