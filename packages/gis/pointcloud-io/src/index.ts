/** Controlled LAS/LAZ IO with a single stable business Tool contract. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { PointCloudRunner } from './runner.ts'
import { parameters, outputSpec } from './schema.ts'

export const name = 'dsh-gis-pointcloud-io'
export const inject = ['subprocess', 'tools']
/** Host deployment settings for this plugin. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Path to the approved pdal executable. */
  pdalBinary: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum points allowed by the deployment. */
  maxPoints: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
export const Config: z<Config> = z.object({
  python: z.string().required(), pdalBinary: z.string().required(), workspaceRoot: z.string().required(),
  maxFileBytes: z.number().required(), maxPoints: z.number().required(),
  maxOutputBytes: z.number().required(), timeoutMs: z.number().required(),
})

export function apply(ctx: Context, config: Config): void {
  const runner = new PointCloudRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: 'pointcloud.io',
      description: 'Inspect, convert, clip or grid-tile LAS/LAZ point clouds through fixed PDAL recipes. No arbitrary pipelines, filters, classification, surface generation, overwrite or reprojection.',
      parameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const cwd = exec.agent?.session.header.cwd
        if (!exec.agent || !cwd) throw Object.assign(new Error('WORKSPACE_REQUIRED: Session workspace is required'), { code: 'WORKSPACE_REQUIRED' })
        return runner.execute(args, { sessionId: exec.agent.id, callId: exec.callId, cwd, signal: exec.signal })
      },
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
