import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { output, parameters, pluginId, toolName } from './contract.ts'
import { AccessRunner } from './runner.ts'

/** Operator-controlled roots and wall-clock limit for the fixed worker. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Directory containing the approved worker runtime. */
  runtimeRoot: string
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = pluginId
export const inject = ['tools', 'sessions', 'subprocess', 'sandboxPolicy']
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  timeoutMs: schema.number().step(1).min(500).max(15_000).default(8000),
})

/** Mount the network access tool after the approved NetworkX worker passes its probe. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new AccessRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Find graph nodes reachable within cost thresholds from a known facility node. '
      + 'Supports outbound and inbound traversal of a static directed graph with an explicit absence of turn restrictions.',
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
