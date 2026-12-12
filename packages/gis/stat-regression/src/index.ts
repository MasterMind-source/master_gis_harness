import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { output, parameters, pluginId, toolName } from './contract.ts'
import { RegressionRunner } from './runner.ts'

/** Operator-controlled roots and wall-clock limit for the fixed worker. */
export interface Config {
  workspaceRoot: string
  runtimeRoot: string
  timeoutMs: number
}

export const name = pluginId
export const inject = ['tools', 'sessions', 'subprocess', 'sandboxPolicy']
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  timeoutMs: schema.number().step(1).min(500).max(15_000).default(8000),
})

/** Mount the regression tool after the approved statsmodels worker passes its probe. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new RegressionRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Fit a predeclared cross-sectional ordinary least squares model with HC3 covariance. '
      + 'Uses a registered numeric table and hash-pinned evidence. Returns in-sample fit and artifact references.',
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
