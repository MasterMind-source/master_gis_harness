/** Publish a fixed SAGA circular mean through the native DSH tool registry. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, tool } from './contract.ts'
import { SagaRunner } from './runner.ts'

/** Immutable dataset revision and attribution approved by the deployment. */
export interface Dataset {
  /** Path of the registered input. */
  path: string
  /** Expected SHA-256 digest of the input bytes. */
  sha256: string
  /** Origin recorded for this registration. */
  source: string
}

/** Trust configuration and upper bounds for one local SAGA deployment. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Canonical asset registry root when Recipe packs are enabled. */
  assetRegistryRoot?: string
  /** Operator-approved SHA-256 values for additional recipe modules. */
  recipeBackendHashes?: Record<string, string>
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Root directory of the approved backend files. */
  backendRoot: string
  /** Expected digests of backend files. */
  backendHashes: Record<string, string>
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = 'gis-ext-saga-gis'
export const inject = ['sessions', 'tools', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  assetRegistryRoot: z.string(),
  recipeBackendHashes: z.dict(z.string()),
  datasets: z.array(z.object({ path: z.string().required(), sha256: z.string().required(), source: z.string().required() })).required(),
  backendRoot: z.string().required(),
  backendHashes: z.dict(z.string()).required(),
  maxInputBytes: z.number().step(1).min(1024).max(16_777_216).default(8_388_608),
  maxCells: z.number().step(1).min(1).max(262_144).default(262_144),
  timeoutMs: z.number().step(1).min(1).max(30_000).default(25_000),
})

/** @param ctx - Native DSH services required by the adapter.
 * @param config - exact local runtime and data approved by the deployment operator. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new SagaRunner(ctx, config)
  await runner.preflight()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Run a bounded saga-gis recipe on an approved GeoTIFF and publish a checked raster and receipt. The v7 SAGA image supports grid_filter only. Slope and aspect require a separately approved ta_morphometry module. Check GRASS/GDAL alternatives.',
      parameters,
      output: { schema: output, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, exec) => runner.execute(args, exec),
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
