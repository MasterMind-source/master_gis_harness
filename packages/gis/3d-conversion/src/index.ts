import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { formats, output, parameters, surfaceOutput, surfaceParameters, toolName } from './contract.ts'
import { ModelRunner } from './runner.ts'

export { workflowContract } from './v8.ts'

/** Trusted input, its revision and source frame. Package paths identify model.json. */
export interface Dataset {
  /** Stable identifier used to reference this registration. */
  id: string
  /** Path of the registered input. */
  path: string
  /** File format expected by the reader. */
  format: typeof formats[number]
  /** Expected revision of the registered input. */
  revision: string
  /** Identifier of the coordinate frame for this object. */
  frameRef: string
  /** Identifier of the registered object. */
  objectId: string
  /** Notes about how this dataset was obtained. */
  sourceNote: string
}

/** Source model axes, units and optional placement in a projected CRS and a declared local height reference. */
export interface Frame {
  /** Stable identifier used to reference this registration. */
  id: string
  /** Coordinate frame convention. */
  kind: 'LOCAL_UNREFERENCED' | 'PROJECTED_ANCHORED'
  /** Axis representing increasing height. */
  upAxis: 'Y' | 'Z'
  /** Unit used for distances in this frame. */
  lengthUnit: 'm' | 'mm'
  /** Origin recorded for this registration. */
  source: string
  /** Horizontal epsg specified by the data provider. */
  horizontalEpsg?: number
  /** Local frame origin in metres. */
  originM?: number[] | null
  /** Height reference specified by the data provider. */
  heightReference?: string
}

/** Limits apply to the source snapshot, codec and published package. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Registered surfaces available to the worker. */
  surfaces?: {
    /** Stable identifier used to reference this registration. */
    id: string
    /** Path of the registered input. */
    path: string
    /** Expected revision of the registered input. */
    revision: string
    /** Height reference specified by the data provider. */
    heightReference: string }[]
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Coordinate frames accepted by this deployment. */
  frames: Frame[]
  /** Maximum input bytes allowed by the deployment. */
  maxInputBytes: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Maximum vertices allowed by the deployment. */
  maxVertices: number
  /** Maximum triangles allowed by the deployment. */
  maxTriangles: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const name = 'gis-3d-conversion'
export const inject = ['sessions', 'tools', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  surfaces: z.array(z.object({ id: z.string().required(), path: z.string().required(),
    revision: z.string().required(), heightReference: z.string().required() })),
  datasets: z.array(z.object({
    id: z.string().required(), path: z.string().required(), format: z.union(formats).required(),
    revision: z.string().required(), frameRef: z.string().required(), objectId: z.string().required(),
    sourceNote: z.string().required(),
  })).required(),
  frames: z.array(z.object({
    id: z.string().required(), kind: z.union(['LOCAL_UNREFERENCED', 'PROJECTED_ANCHORED'] as const).required(),
    upAxis: z.union(['Y', 'Z'] as const).required(), lengthUnit: z.union(['m', 'mm'] as const).required(),
    source: z.string().required(), horizontalEpsg: z.number().step(1).min(1).max(999_999),
    originM: z.union([z.array(z.number()), z.const(null)]), heightReference: z.string(),
  })).required(),
  maxInputBytes: z.number().step(1).min(1024).max(48_000_000).default(16_000_000),
  maxOutputBytes: z.number().step(1).min(4096).max(80_000_000).default(24_000_000),
  maxVertices: z.number().step(1).min(3).max(500_000).default(150_000),
  maxTriangles: z.number().step(1).min(1).max(900_000).default(300_000),
  timeoutMs: z.number().step(1).min(1).max(180_000).default(30_000),
})

/** @param ctx - Native DSH services required by the adapter. @param config - trusted model registration. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new ModelRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Convert registered static ASCII PLY triangle meshes to a three_d_model/1 package or export a registered package to PLY. Preserves the approved frame and verifies vertex, face and property readback.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify({
        operation: value.operation, session_id: value.session_id, call_id: value.call_id, receipt_ref: value.receipt_ref,
        coordinate_context_ref: value.coordinate_context_ref,
        ok: value.ok, target_format: value.target_format, artifact_ref: value.artifact_ref,
        model_revision: value.model_revision, counts: value.counts, qc: value.qc, evidence: value.evidence, limitations: value.limitations,
      }) }],
    },
    execute: (args, execution) => runner.execute(args, execution),
  })
  if (config.surfaces?.length) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'three_d.convert_surface',
      description: 'Convert an approved metre DEM or DSM GeoTIFF into a static local metre GLB with a geolocation receipt.',
      parameters: surfaceParameters,
      output: { schema: surfaceOutput,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, execution) => runner.executeSurface(args, execution),
    })))
  }
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
