/** Register Session-authorized regression tools for the installed worker. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import {
  output, parameters, pluginId, toolName, prepareName, prepareParameters, preparedOutput,
  validateName, validateParameters, validationOutput,
} from './contract.ts'
import { RegressionRunner } from './runner.ts'

/** Operator-controlled roots and wall-clock limit for the fixed worker. */
export interface Config {
  /** Canonical directory shared by the Session and its write policy. */
  workspaceRoot: string
  /** Separate Python wheel directory. Provision osgeo here for raster tools. */
  runtimeRoot: string
  /** Worker wall-clock budget in milliseconds, including snapshot preparation on calls. */
  timeoutMs: number
}

/** Loader identity. */
export const name = pluginId
/** Services required for native, workspace-authorized execution. */
export const inject = ['tools', 'sessions', 'subprocess', 'sandboxPolicy']
/** Validate the deployment before the backend probe. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  timeoutMs: schema.number().step(1).min(500).max(15_000).default(8000),
})

/**
 * Register the tools supported by the probed runtime as one reversible effect.
 * @param ctx - Native host services.
 * @param config - Approved local directories and timeout.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new RegressionRunner(ctx, config)
  const raster = await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Fit a predeclared cross-sectional ordinary least squares model with HC3 covariance. '
      + 'Uses a registered numeric table and hash-pinned evidence. Returns in-sample fit and artifact references.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, execution) => runner.fit(args, execution),
  })
  const tools = [tool]
  if (raster) {
    tools.push(defineTool({
      name: prepareName,
      description: 'Convert training raster-samples/1 to OLS fit inputs for Chl-a versus B4/B3. Scientific assumptions remain unknown.',
      parameters: prepareParameters,
      output: { schema: preparedOutput, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, execution) => runner.prepare(args, execution),
    }), defineTool({
      name: validateName,
      description: 'Score validation raster-samples/1 using the final Chl-a GeoTIFF. Reject disagreement with the B4/B3 fit and save point residuals.',
      parameters: validateParameters,
      output: { schema: validationOutput, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, execution) => runner.validate(args, execution),
    }))
  }
  ctx.effect(() => {
    const disposers: (() => void)[] = []
    const unregister = () => { for (const dispose of disposers.reverse()) dispose() }
    try {
      for (const definition of tools) disposers.push(ctx.tools.register(definition))
    } catch (error) {
      unregister()
      throw error
    }
    return async () => { unregister(); await runner.dispose() }
  })
}
