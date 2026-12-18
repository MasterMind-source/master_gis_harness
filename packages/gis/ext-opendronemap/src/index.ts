import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { output, parameters, pluginId, toolName } from './contract.ts'
import { DatasetRunner } from './runner.ts'

/** Operator-approved source files and attribution for one dataset. */
export interface Dataset {
  /** Stable identifier used to reference this registration. */
  id: string
  /** Origin recorded for this registration. */
  source: string
  /** Terms governing use of the asset. */
  license: string
  /** Images associated with the approved dataset. */
  images: {
    /** Path of the registered input. */
    path: string
    /** Expected SHA-256 digest of the input bytes. */
    sha256: string }[]
}

/** Deployment roots, approved datasets and wall-clock limit for the fixed recipe. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Directory containing the approved worker runtime. */
  runtimeRoot: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = pluginId
export const inject = ['tools', 'sessions', 'subprocess', 'sandboxPolicy']
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    images: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
  })).required(),
  timeoutMs: schema.number().step(1).min(1000).max(30_000).default(15_000),
})

/** Register one fixed dataset-stage recipe after the isolated ODM runtime probe. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new DatasetRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Load an approved JPEG set in OpenDroneMap 3.6.2 and verify the accepted images and raster dimensions.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, execution) => runner.execute(args, execution),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
