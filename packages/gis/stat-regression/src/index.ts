/** Register Session-authorized regression tools for the installed worker. @module */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { MemoryTierGiB } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import {
  output, parameters, pluginId, toolName, prepareName, prepareParameters, preparedOutput,
  validateName, validateParameters, validationOutput,
} from './contract.ts'
import profile from './backend-profile.json' with { type: 'json' }
import { RegressionRunner } from './runner.ts'

/** Operator-controlled roots and wall-clock limit for the fixed worker. */
export interface Config {
  /** Canonical directory shared by the Session and its write policy. */
  workspaceRoot: string
  /** Absolute asset registry root for explicit dataset profile calls. */
  assetRegistryRoot?: string
  /** Separate Python wheel directory. Provision osgeo here for raster tools. */
  runtimeRoot: string
  /** Optional sandbox memory tier in GiB. */
  memoryTierGiB?: MemoryTierGiB | null
  /** Optional sandbox staging limit in bytes. */
  stagingBytes?: number | null
  /** Worker wall-clock budget in milliseconds, including snapshot preparation on calls. */
  timeoutMs: number
}

/** Loader identity. */
export const name = pluginId
/** Services required for native, workspace-authorized execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
/** Validate the deployment before the backend probe. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  assetRegistryRoot: schema.string(),
  runtimeRoot: schema.string().required(),
  memoryTierGiB: schema.union([schema.const(1), schema.const(2), schema.const(4)]),
  stagingBytes: schema.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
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
  const tool = withComposite(ctx, defineTool({
    name: toolName,
    description: 'Fit a predeclared cross-sectional ordinary least squares model with HC3 covariance. '
      + 'Uses a registered numeric table and hash-pinned evidence. Returns in-sample fit and artifact references. '
      + 'For approved scientific regression operators, call gis_extension_run_operator with capability_tag stat.regression.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, execution) => runner.fit(args, execution),
  }), import.meta.url,
  'One assets JSON {x:number[][],y:number[],coordinates:[east,north][]} to .json residual diagnostics. options {sha256} pins input.', {
    workspaceRoot: config.workspaceRoot, timeoutMs: config.timeoutMs,
    maxFileBytes: profile.limits.inputBytes, maxOutputBytes: profile.limits.outputBytes,
    outputRoot: 'runs',
    authorize: (exec, inputs, options) => {
      if (exec.agent && ctx.sessions.get(exec.agent.id) === exec.agent.session && inputs[0]?.startsWith('assets/')
        && typeof options.sha256 === 'string' && /^[a-f0-9]{64}$/.test(options.sha256)) return [options.sha256]
    },
  })
  const tools = [tool]
  if (raster) {
    tools.push(defineTool({
      name: prepareName,
      description: 'Convert training raster-samples/1 to OLS fit inputs for a selected band ratio and response. Scientific assumptions remain unknown.',
      parameters: prepareParameters,
      output: { schema: preparedOutput, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, execution) => runner.prepare(args, execution),
    }), defineTool({
      name: validateName,
      description: 'Score validation raster-samples/1 using the final prediction GeoTIFF. Reject disagreement with the declared band-ratio fit and save point residuals.',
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
