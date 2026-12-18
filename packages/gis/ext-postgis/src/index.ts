/** Publish one bounded point-radius query through the native DSH tool registry. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, tool } from './contract.ts'
import { PostgisRunner } from './runner.ts'

/** Trusted deployment identity and the sole dataset admitted to the query. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Local socket used for the approved connection. */
  socketPath: string
  /** Reference to the authorized database connection. */
  connectionRef: string
  /** Identifier of the approved dataset. */
  datasetRef: string
  /** Expected revision of the dataset. */
  datasetRevision: string
  /** Expected SHA-256 digest of the dataset. */
  datasetSha256: string
  /** PostgreSQL object ID of the authorized relation. */
  relationOid: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = 'gis-ext-postgis'
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  socketPath: z.string().required(),
  connectionRef: z.string().required(),
  datasetRef: z.string().required(),
  datasetRevision: z.string().required(),
  datasetSha256: z.string().required(),
  relationOid: z.number().step(1).min(1).max(4_294_967_295).required(),
  timeoutMs: z.number().step(1).min(500).max(12_000).default(9000),
})

/** @param ctx - native DSH services. @param config - approved socket, relation and dataset identity. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new PostgisRunner(ctx, config)
  await runner.preflight()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Find stable point IDs within a bounded EPSG:26918 radius in the approved PostGIS dataset. Writes a JSON list and receipt.',
      parameters,
      output: { schema: output, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, exec) => runner.execute(args, exec),
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
