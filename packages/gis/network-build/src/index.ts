import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, toolName } from './contract.ts'
import { NetworkRunner } from './runner.ts'

/** Approved input path, field roles and source provenance. */
export interface Dataset {
  path: string
  layer: string
  idField: string
  levelField: string
  directionField: string
  bridgeField?: string
  tunnelField?: string
  speedField?: string
  speedUnit?: 'km/h' | 'm/s'
  licenseRef: string
  acquiredAt: string
  sourceUrl: string
  sourceSha256?: string
  turnsStatus: 'EXPLICIT_NONE_DECLARED' | 'UNKNOWN'
}

/** Deployment workspace, isolated backend and ceilings. */
export interface Config {
  workspaceRoot: string
  backendRoot: string
  datasets: Dataset[]
  maxInputBytes: number
  maxOutputBytes: number
  maxFeatures: number
  maxNodes: number
  maxArcs: number
  maxVertices: number
  maxIntersectionChecks: number
  timeoutMs: number
}

export const name = 'gis-network-build'
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  backendRoot: z.string().required(),
  datasets: z.array(z.object({
    path: z.string().required(), layer: z.string().required(), idField: z.string().required(),
    levelField: z.string().required(), directionField: z.string().required(),
    bridgeField: z.string(), tunnelField: z.string(), speedField: z.string(),
    speedUnit: z.union(['km/h', 'm/s'] as const),
    licenseRef: z.string().required(), acquiredAt: z.string().required(), sourceUrl: z.string().required(),
    sourceSha256: z.string(),
    turnsStatus: z.union(['EXPLICIT_NONE_DECLARED', 'UNKNOWN'] as const).required(),
  })).required(),
  maxInputBytes: z.number().step(1).min(4096).max(100_000_000).default(24_000_000),
  maxOutputBytes: z.number().step(1).min(16_384).max(200_000_000).default(67_108_864),
  maxFeatures: z.number().step(1).min(1).max(100_000).default(64_000),
  maxNodes: z.number().step(1).min(1).max(200_000).default(24_000),
  maxArcs: z.number().step(1).min(1).max(400_000).default(64_000),
  maxVertices: z.number().step(1).min(2).max(2_000_000).default(300_000),
  maxIntersectionChecks: z.number().step(1).min(1).max(2_000_000).default(500_000),
  timeoutMs: z.number().step(1).min(1).max(180_000).default(45_000),
})

/** @param ctx - native Host services. @param config - trusted road-file registrations and limits. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new NetworkRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Default graph budgets are 24,000 nodes and 64,000 directed arcs. Build a versioned directed road multigraph from registered pre-noded GeoPackage roads. Validates same-level junctions, direction and planar length or static time. Writes a graph, manifest and QC in a new Session runs directory.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify({ status: value.status, graph: value.graph, qc: value.qc }) }],
    },
    execute: (args, execution) => runner.execute(args, execution),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
