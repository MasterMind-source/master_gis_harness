/** Native GDAL terrain derivative tool. @module */
import type { Context } from '@deepseek-ai/cordis'

import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-api-job-controller'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { reconcileTerrainJobs, runTerrainJob, terrainRecovery } from './jobs.ts'
import { TerrainRunner } from './runner.ts'
import { failure, outputSchema, parameters, terrainTool, type Request } from './schema.ts'

export { workflowContract } from './v8.ts'

export const name = 'dsh-gis-terrain-derivatives'
export const inject = ['tools', 'sandboxPolicy']

/** Required runtime, authorized workspace roots and resource ceilings. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Filesystem roots approved for local access. */
  trustedRoots: string[]
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  python: z.string().required(),
  trustedRoots: z.array(z.string()).required(),
  gdalVersion: z.string().required(),
  maxFileBytes: z.number().required(),
  maxCells: z.number().required(),
  maxOutputBytes: z.number().required(),
  memoryBytes: z.number().required(),
  timeoutMs: z.number().required(),
})

/** @param ctx - native tool and worker providers. @param config - backend and Session workspace policy. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new TerrainRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  const controllerBinding = ctx.inject(['jobs', 'jobController'], scope => scope.jobs.attachController('GIS terrain browser controller'))
  if (ctx.get('jobs') && ctx.get('jobController')) await controllerBinding
  const recoveryBinding = ctx.inject(['sessionProjections', 'jobs'], async (scope) => {
    const recovery = await scope.sessionProjections.register(terrainRecovery)
    const owner = scopeOf(ctx) as Agent | undefined
    const recovered = new WeakSet<Agent>()
    function reconcile(agent: Agent) {
      if ((owner && owner !== agent) || recovered.has(agent)) return
      try {
        reconcileTerrainJobs(scope.jobs, agent.session, recovery.stateOf(agent.session).interrupted)
        recovered.add(agent)
      } catch (error) { scope.logger.warn('Terrain job reconciliation unavailable', error) }
    }
    scope.on('agent/created', ({ agent }) => { reconcile(agent) })
    if (owner) reconcile(owner)
  })
  if (ctx.get('sessionProjections') && ctx.get('jobs')) await recoveryBinding
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: terrainTool,
      description: 'Derive Horn slope (degrees) or downslope aspect (clockwise from grid north).',
      parameters,
      output: {
        schema: { ...outputSchema, properties: { ...outputSchema.properties, jobId: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent.id) throw failure('WORKSPACE', 'An authenticated Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) {
          throw failure('PERMISSION', 'The Session needs write access to publish a GeoTIFF')
        }
        const request: Request = { tool: terrainTool, args }
        const identity = { sessionId: session.id, callId: exec.callId }
        const jobs = ctx.get('jobs')
        if (!jobs) return runner.execute(request, cwd, exec.signal, identity)
        return runTerrainJob(jobs, session, exec, (signal, progress) => runner.execute(request, cwd, signal, identity, progress))
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}
