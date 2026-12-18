import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, toolName } from './contract.ts'
import { NetworkRunner } from './runner.ts'

/** Approved input path, field roles and source history. */
export interface Dataset {
  /** Path of the registered input. */
  path: string
  /** Layer selected from the registered dataset. */
  layer: string
  /** Column containing id values. */
  idField: string
  /** Column containing level values. */
  levelField: string
  /** Column containing direction values. */
  directionField: string
  /** Column containing bridge values. */
  bridgeField?: string
  /** Column containing tunnel values. */
  tunnelField?: string
  /** Column containing speed values. */
  speedField?: string
  /** Speed unit specified by the data provider. */
  speedUnit?: 'km/h' | 'm/s'
  /** Reference to the license governing the dataset. */
  licenseRef: string
  /** Acquisition timestamp of this observation. */
  acquiredAt: string
  /** Location from which the dataset was obtained. */
  sourceUrl: string
  /** Expected SHA-256 digest of the source. */
  sourceSha256?: string
  /** Turns status specified by the data provider. */
  turnsStatus: 'EXPLICIT_NONE_DECLARED' | 'UNKNOWN'
}

/** Deployment workspace, isolated backend and ceilings. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Root directory of the approved backend files. */
  backendRoot: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Maximum features allowed by the deployment. */
  maxFeatures: number
  /** Maximum nodes allowed by the deployment. */
  maxNodes: number
  /** Maximum arcs allowed by the deployment. */
  maxArcs: number
  /** Maximum vertices allowed by the deployment. */
  maxVertices: number
  /** Maximum intersection checks allowed by the deployment. */
  maxIntersectionChecks: number
  /** Execution deadline in milliseconds. */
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
