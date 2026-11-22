/** Native GDAL terrain derivative tool. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { TerrainRunner } from './runner.ts'
import { failure, outputSchema, parameters, terrainTool } from './schema.ts'

export const name = 'dsh-gis-terrain-derivatives'
export const inject = ['tools', 'subprocess', 'sandboxPolicy']

/** Required runtime, authorized workspace roots and resource ceilings. */
export interface Config {
  python: string
  trustedRoots: string[]
  gdalVersion: string
  maxFileBytes: number
  maxCells: number
  maxOutputBytes: number
  memoryBytes: number
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  trustedRoots: z.array(z.string()).required(),
  gdalVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxCells: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/** @param ctx - native tool and worker providers. @param config - backend and Session workspace policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new TerrainRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: terrainTool,
      description: 'Derive one slope or aspect Float32 GeoTIFF from a local metre DEM with GDAL Horn. Slope is in degrees; aspect is the downslope azimuth from grid north.',
      parameters,
      output: {
        schema: outputSchema,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent?.id) throw failure('WORKSPACE', 'An authenticated Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
          throw failure('PERMISSION', 'The Session needs write access to publish a GeoTIFF')
        }
        return runner.execute({ tool: terrainTool, args }, cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
