import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'

import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { output, parameters, pluginId, toolName } from './contract.ts'
import { DistanceRunner } from './runner.ts'

export { workflowContract } from './v8.ts'

/** Trusted document identity and point registration. */
export interface Dataset {
  /** Stable identifier used to reference this registration. */
  id: string
  /** Path of the registered input. */
  path: string
  /** Expected revision of the registered input. */
  revision: string
  /** Identifier of the registered object. */
  objectId: string
  /** Identifier of the coordinate frame for this object. */
  frameRef: string
  /** Origin recorded for this registration. */
  source: string
}

/** An operator-approved local XYZ frame. Its horizontal and vertical units are metres. */
export interface Frame {
  /** Stable identifier used to reference this registration. */
  id: string
  /** Datum or local reference for vertical coordinates. */
  verticalReference: string
  /** Origin recorded for this registration. */
  source: string
}

/** Deployment configuration for the currently authorized workspace and fixed worker. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Directory containing the approved worker runtime. */
  runtimeRoot: string
  /** Selects the approved SFCGAL and CGAL library versions for the local worker. */
  runtimeProfile?: string
  /** Dataset registrations available to this deployment. */
  datasets: Dataset[]
  /** Coordinate frames accepted by this deployment. */
  frames: Frame[]
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

/** Canonical plugin identity. */
export const name = pluginId
/** Required host services. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']

/** Deployment fields only. The model cannot select the native build. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  runtimeProfile: schema.string().default('fedora43'),
  datasets: schema.array(schema.object({
    id: schema.string().required(), path: schema.string().required(), revision: schema.string().required(),
    objectId: schema.string().required(), frameRef: schema.string().required(), source: schema.string().required(),
  })).required(),
  frames: schema.array(schema.object({
    id: schema.string().required(), verticalReference: schema.string().required(), source: schema.string().required(),
  })).required(),
  timeoutMs: schema.number().step(1).min(500).max(10_000).default(5000),
})

/** Mount the single SFCGAL capability after the isolated worker passes its startup probe. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const runner = new DistanceRunner(ctx, config)
  await runner.preflight()
  const tool = defineTool({
    name: toolName,
    description: 'Measure 3D Euclidean distance between two registered Point Z WKT objects in the same local metre frame with a known vertical reference. No mesh or datum conversion.',
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify({
        operation: value.operation, session_id: value.session_id, call_id: value.call_id, receipt_ref: value.receipt_ref,
        ok: value.ok, result: value.result, output_artifact_ref: value.output_artifact_ref,
        distance_m: value.result.distance_m,
        displacement: value.displacement,
        evidence: value.evidence,
        qc: value.qc,
        artifact_ref: value.output_artifact_ref,
      }) }],
    },
    execute: (args, execution) => runner.execute(args, execution),
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await runner.dispose() }
  })
}
