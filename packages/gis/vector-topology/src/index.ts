/** Fixed read-only topology diagnostics using the Host's native local subprocess provider. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { TopologyEngine, TopologyError, type EngineConfig } from './engine.ts'

/** Explicit runtime, authorization root and bounded deployment resources. */
export interface Config extends EngineConfig {}
/** Required deployment choices; there is no runtime discovery or fallback. */
export const Config = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(),
  maxFileBytes: z.number().min(1).max(134217728).required(),
  maxOutputBytes: z.number().min(1).max(134217728).required(),
  maxFeatures: z.number().min(1).max(100000).required(),
  maxPairs: z.number().min(1).max(1000000).required(),
  maxVertices: z.number().min(1).max(1000000).required(),
  maxIssues: z.number().min(1).max(1000).required(),
  timeoutMs: z.number().min(1).max(300000).required(),
})
/** Sole logical topology plugin identity. */
export const name = 'gis-vector-topology'
/** Existing Host local process provider and native Tools registry. */
export const inject = ['tools', 'subprocess']
/**
 * Register diagnostics and await active process exit on scope disposal.
 * @param ctx - Native tool and subprocess services.
 * @param config - Approved Linux runtime, Session root and caps.
 */
export function apply(ctx: Context, config: Config): void {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new TopologyError('BACKEND_UNAVAILABLE', 'Existing Host local subprocess provider required')
  const engine = new TopologyEngine(ctx.subprocess, config)
  ctx.effect(() => () => engine.dispose())
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vector.topology.validate',
    description: 'Diagnose geometry validity, polygon self-intersections and explicit polygon coverage overlaps/gaps without changing source data. Returns source FIDs, issue locations, planar areas and full scan evidence. Truncation or blocked rules cannot establish a clean pass; dataset scientific suitability requires review.',
    parameters: {
      input: { type: 'string', required: true, description: 'Up to 100000 features and 128 MiB including domain. Session-relative read-only plain .gpkg; no links or sidecars. Only the documented stock GDAL GeoPackage schema, canonical triggers and declared RTree indexes are supported; custom schemas are refused.' },
      layer: { type: 'string', required: true, description: 'Explicit source layer, letter followed by up to 62 letters, digits or underscores. Linear XY geometries only.' },
      ruleSetVersion: { type: 'string', required: true, enum: ['topology-v1'], description: 'Reviewed fixed rule version.' },
      rules: { type: 'array', required: true, items: { type: 'string', enum: ['geometry_validity','self_intersection','must_not_overlap','must_not_have_gaps'] }, description: 'Unique selected rules. Self-intersection means GEOS polygon/ring validity errors; non-simple lines are not invalid polygons.' },
      domain: { type: 'object', properties: { input: { type: 'string', required: true }, layer: { type: 'string', required: true } }, additionalProperties: false, description: 'Required for either coverage rule; explicit .gpkg path and layer with exactly one valid XY polygon containing every source polygon, in the same projected CRS. Areas use native planar units; no snapping or reprojection.' },
      maxIssues: { type: 'integer', required: true, description: 'Positive issue return cap within deployment maxIssues; scanning continues to exact totals. Truncated results never pass.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const root = exec.agent?.session.header.cwd
      if (!root) throw new TopologyError('WORKSPACE', 'Native Session workspace required')
      return engine.validate(args, { workspaceRoot: root, sessionId: exec.agent.session.id, callId: exec.callId, signal: exec.signal })
    },
  })))
}
