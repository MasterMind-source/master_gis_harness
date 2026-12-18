/** Fixed local PDAL statistics for an approved LAS source. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, toolName } from './contract.ts'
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

/** Local deployment approval and bounds for the only enabled recipe. */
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
}

export const name = 'gis-ext-pdal'
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
export const Config: z<Config> = z.object({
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

/** @param ctx - native Session, tool, subprocess and authorization services.
 * @param config - operator-approved datasets and installed binary identities. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new PdalRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Compute X, Y and Z counts, minima, maxima and means for one approved LAS 1.2 file. Save a verified JSON statistics report and receipt in a fresh Session runs directory.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => runner.execute(args, exec),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
