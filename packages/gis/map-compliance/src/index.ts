/** Native bounded map technical-quality and legal-review precheck. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { ComplianceRunner } from './runner.ts'
import { failure, complianceOutput, complianceParameters, complianceTool } from './schema.ts'

export const name = 'dsh-gis-map-compliance'
export const inject = ['tools', 'sandboxPolicy']

/** Required local runtime, authorized roots, and resource ceilings. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Canonical host registry root for pinned rule packs. */
  registryRoot?: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** Prefix of the approved QGIS installation. */
  qgisPrefix: string
  /** Required qgis version. */
  qgisVersion: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum zones allowed by the deployment. */
  maxZones: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  registryRoot: z.string(),
  trustedRoots: z.array(z.string()).required(),
  qgisPrefix: z.string().required(),
  qgisVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxZones: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/** @param ctx - native tool providers. @param config - backend and workspace policy. */
export function apply(ctx: Context, config: Config): void {
  const runner = new ComplianceRunner(config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: complianceTool,
      description: 'Run versioned technical map checks and return explicit UNKNOWN legal-review findings. This is a precheck and never a statutory approval.',
      parameters: complianceParameters,
      output: {
        schema: complianceOutput,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd) throw failure('WORKSPACE', 'A Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
          throw failure('PERMISSION', 'The Session needs write access to publish a compliance report')
        }
        const workflow = exec.toolSet && 'gisWorkflow' in exec.toolSet ? exec.toolSet.gisWorkflow : undefined
        return await runner.execute(args, cwd, exec.signal, { sessionId: session.id, callId: exec.callId }, workflow, () => {
          const current = ctx.sandboxPolicy.resolve({ session })
          if (current.workspaceRoot !== cwd || current.mode === 'read-only') {
            throw failure('PERMISSION', 'The Session needs write access to publish a compliance report')
          }
        })
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
