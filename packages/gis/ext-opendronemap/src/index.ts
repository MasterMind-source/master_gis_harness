import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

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

/** Deployment roots, approved datasets and wall-clock limits for ODM recipes. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Canonical rootfs of the pinned ODM image, including its usr and code directories. */
  runtimeRoot: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Optional deadline for reconstruction and export recipes. */
  recipeTimeoutMs?: number
  /** Canonical registry directory for optional recipe packs. */
  assetRegistryRoot?: string
}

export const name = pluginId
export const inject = ['tools', 'sessions', 'sandboxPolicy']
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  recipeTimeoutMs: schema.number().step(1).min(1000).max(180_000),
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    images: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
  })).required(),
  timeoutMs: schema.number().step(1).min(1000).max(30_000).default(15_000),
})

/** Register the ODM recipe tool after the isolated runtime probe.
 * @param ctx - Native Session, tool and authorization services.
 * @param config - Operator-approved workspace, runtime and datasets.
 * @returns Completion of the runtime probe and tool registration. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new DatasetRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Use OpenDroneMap to inspect approved JPEGs or produce a bounded reconstruction product.',
    parameters,
    output: {
      schema: { oneOf: [output, { type: 'object', additionalProperties: true, properties: {
        schema_id: { type: 'string', const: 'gis-harness/odm-recipe-result@1.0', required: true },
      } }] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, execution) => runner.execute(args, execution),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
