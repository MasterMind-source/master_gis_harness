/** Fixed polygon Tools with native execution, independent QC and exclusive publication. */
import { type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { OverlayEngine, OverlayError, type EngineConfig } from './engine.ts'
import { parameters } from './schema.ts'
/** Explicit approved runtime, authorization and positive resource budgets. */
export interface Config extends EngineConfig {}
/** Deployment configuration; backend selection and precision checks are never inferred. */
export const Config = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(), qgisPrefix: z.string().required(),
  qgisVersion: z.string().required(), gdalVersion: z.string().required(), geosVersion: z.string().required(),
  maxFileBytes: z.number().required(), maxOutputBytes: z.number().required(), maxFeatures: z.number().required(),
  maxFields: z.number().required(), maxComparisons: z.number().required(), timeoutMs: z.number().required(),
  qcAbsoluteAreaTolerance: z.number().required(), qcRelativeAreaTolerance: z.number().required(),
})
/** Canonical logical Plugin identity. */
export const name = 'gis-vector-overlay'
/** Existing native Tools and local subprocess provider are required. */
export const inject = ['tools', 'subprocess']
/**
 * Register only this plugin's four fixed overlay Tools. Disposal aborts and joins active work.
 * @param ctx - Native Tools and subprocess services.
 * @param config - Explicit deployment authorization, runtime and budgets.
 */
export function apply(ctx: Context, config: Config): void {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new OverlayError('NOT_READY', 'Existing Host local subprocess provider required')
  const engine = new OverlayEngine(ctx.subprocess, config)
  ctx.effect(() => () => engine.dispose())
  const descriptions = {
    intersection: 'Intersect polygons A and B into a new GeoPackage, retaining A fields and overlay_-prefixed B fields with source lineage. Returns independent geometry/attribute QC and hashes.',
    union: 'Overlay polygons A and B as intersection and side-only fragments with nullable source lineage and attributes. Creates a new GeoPackage; does not dissolve source features.',
    difference: 'Subtract B from A (A\\B), retaining only A attributes and lineage in a new GeoPackage. Returns independent geometry/attribute QC and hashes; fully covered A yields a legal empty result.',
    erase: 'Erase B from A (A\\B), retaining only A attributes and lineage in a new GeoPackage. Returns independent geometry/attribute QC and hashes; fully covered A yields a legal empty result.',
  }
  for (const operation of ['intersection', 'union', 'difference', 'erase'] as const) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: `vector.overlay.${operation}`, description: descriptions[operation], parameters,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (!exec.agent?.session.header.cwd) throw new OverlayError('WORKSPACE', 'Native Session required')
        return engine.overlay(operation, args, { workspaceRoot: exec.agent.session.header.cwd, sessionId: exec.agent.session.id,
          callId: exec.callId, signal: exec.signal })
      },
    })))
  }
}
