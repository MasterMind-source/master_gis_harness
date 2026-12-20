/** Registration for the bounded LAS filter. @module */
import type { Context } from '@deepseek-ai/cordis'

import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { FilterRunner } from './runner.ts'
import { FilterError, outputSpec, parameters, tool } from './schema.ts'

export { workflowContract } from './schema.ts'

/** Cordis plugin name. */
export const name = 'gis-pointcloud-processing'
/** Native services required at activation. */
export const inject = ['tools']

/** Host-selected executable, workspace authorization and per-call budgets. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum points allowed by the deployment. */
  maxPoints: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

/** Loader schema for host settings. */
export const Config: Schema<Config> = Schema.object({
  python: Schema.string().required(), workspaceRoot: Schema.string().required(),
  maxFileBytes: Schema.number().required(), maxPoints: Schema.number().required(), timeoutMs: Schema.number().required(),
})

/** Register the filter and dispose its process scope on unload.
 * @param ctx Plugin context.
 * @param config Validated host settings.
 */
export function apply(ctx: Context, config: Config): void {
  const runner = new FilterRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Keep points whose Z or intensity is inside one inclusive range, writing a new LAS and returning a checked receipt.',
      parameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        if (!session?.header.cwd || exec.agent?.id !== session.id) throw new FilterError('WORKSPACE_REQUIRED', 'Use this tool from a Session with an authorized workspace.')
        return runner.execute(args, session.header.cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
      },
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}
