import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { output, parameters, pluginId, toolName } from './contract.ts'
import { RouteRunner } from './runner.ts'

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

/** Mount the routing tool after the approved NetworkX worker passes its probe. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new RouteRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Find a static directed shortest path between two node IDs in an authorized versioned network graph. '
      + 'The graph must explicitly declare no turn restrictions. Returns the cost and route artifact references.',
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
