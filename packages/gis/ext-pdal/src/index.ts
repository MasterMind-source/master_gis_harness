/** Bounded local PDAL recipes for approved LAS sources. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, toolName } from './contract.ts'
import { recipeFields } from './recipes.ts'
import { PdalRunner } from './runner.ts'

/** An operator-approved immutable LAS revision and source attribution. */
export interface Dataset {
  /** Path of the registered input. */
  path: string
  /** Expected SHA-256 digest of the input bytes. */
  sha256: string
  /** Origin recorded for this registration. */
  source: string
}

/** Local deployment approval and limits for the PDAL recipe family. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Expected SHA-256 digest of the binary. */
  binarySha256: string
  /** Expected SHA-256 digest of the native library. */
  librarySha256: string
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes: number
  /** Maximum points allowed by the deployment. */
  maxPoints: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Canonical registry directory for optional recipe packs. */
  assetRegistryRoot?: string
}

export const name = 'gis-ext-pdal'
export const inject = ['sessions', 'tools', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  assetRegistryRoot: z.string(),
  workspaceRoot: z.string().required(),
  binarySha256: z.string().required(),
  librarySha256: z.string().required(),
  datasets: z.array(z.object({
    path: z.string().required(),
    sha256: z.string().required(),
    source: z.string().required(),
  })).required(),
  maxInputBytes: z.number().step(1).min(1024).max(67_108_864).default(32_000_000),
  maxPoints: z.number().step(1).min(1).max(1_000_000).default(500_000),
  timeoutMs: z.number().step(1).min(1).max(30_000).default(30_000),
})

/** @param ctx - native Session, tool and authorization services.
 * @param config - Operator-approved datasets and installed binary identities.
 * @returns Completion of the runtime probe and tool registration. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new PdalRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Run a bounded PDAL recipe against an approved LAS file and publish its result and receipt.',
    parameters: { ...parameters, ...recipeFields, recipeId: { ...recipeFields.recipeId, required: true } },
    output: {
      schema: { oneOf: [output, { type: 'object', additionalProperties: true, properties: {
        schemaVersion: { type: 'integer', const: 2, required: true },
      } }] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => runner.execute(args, exec),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
