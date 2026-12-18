/** Native GDAL terrain surface model Tool. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { SurfaceModelRunner } from './runner.ts'
import { failure, outputSchema, parameters, surfaceModelTool } from './schema.ts'

export const name = 'dsh-gis-terrain-surface-model'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']
/** Host deployment settings for this plugin. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  python: z.string().required(), trustedRoots: z.array(z.string()).required(), gdalVersion: z.string().required(),
  maxFileBytes: z.number().required(), maxCells: z.number().required(), maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})

export function apply(ctx: Context, config: Config): void {
  const runner = new SurfaceModelRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: surfaceModelTool,
      description: 'Measure DEM surfaces with strict grid, unit, CRS, NoData and source history checks. Scientific validation remains explicitly unverified.',
      parameters,
      output: { schema: outputSchema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent.id) throw failure('WORKSPACE', 'An authenticated Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) throw failure('PERMISSION', 'The Session needs write access to publish terrain output')
        return runner.execute({ tool: surfaceModelTool, args }, cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
