/** Publish a fixed WhiteboxTools local range through the native DSH tool registry. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, tool } from './contract.ts'
import { WhiteboxRunner } from './runner.ts'

/** Immutable dataset revision and attribution approved by the deployment. */
export interface Dataset {
  /** Path of the registered input. */
  path: string
  /** Expected SHA-256 digest of the input bytes. */
  sha256: string
  /** Origin recorded for this registration. */
  source: string
}

/** Trust configuration and upper bounds for one local WhiteboxTools deployment. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Path to the approved backend executable. */
  backendBinary: string
  /** Expected SHA-256 digest of the backend. */
  backendSha256: string
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = 'gis-ext-whitebox'
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  datasets: z.array(z.object({ path: z.string().required(), sha256: z.string().required(), source: z.string().required() })).required(),
  backendBinary: z.string().required(),
  backendSha256: z.string().required(),
  maxInputBytes: z.number().step(1).min(1024).max(16_777_216).default(8_388_608),
  maxCells: z.number().step(1).min(1).max(262_144).default(262_144),
  timeoutMs: z.number().step(1).min(1).max(30_000).default(25_000),
})

/** @param ctx - native tool, Session, sandbox policy and subprocess services.
 * @param config - exact local runtime and data approved by the deployment operator. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new WhiteboxRunner(ctx, config)
  await runner.preflight()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Measure the maximum minus minimum in each full 3- or 5-cell rectangular neighborhood of an approved GeoTIFF. Mask incomplete windows and write a same-grid GeoTIFF and receipt.',
      parameters,
      output: { schema: output, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, exec) => runner.execute(args, exec),
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
