/** Native coordinate plugin: one Tool owner and one bounded internal point service. */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { CoordinateEngine, CoordinateError, type EngineConfig, type ExecutionContext, type ObjectValue, type PointRequest } from './engine.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { /** Host-owned bounded coordinate executor. */ gisCoordinate: CoordinateService }
}
/** Required Host deployment choices; a shorter timeout can tighten the 120-second ceiling. */
export interface Config extends EngineConfig {}
/** Explicit configuration; no implicit backend discovery or fallback. */
export const Config = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(), projDatabase: z.string().required(),
  timeoutMs: z.number().min(1).max(120000).default(30000),
  maxFileBytes: z.number().min(1).max(134217728).default(134217728),
  maxFeatures: z.number().min(1).max(100000).default(100000),
  maxWkbBytes: z.number().min(1).max(67108864).default(67108864),
})
/** Unique logical Plugin identity. */
export const name = 'gis-coordinate'
/** Native services; no parallel GIS process backend. */
export const inject = ['tools', 'subprocess']
/** Host-owned point entry; never registered as an extra model Tool. */
export class CoordinateService extends Service {
  /** @param ctx - Host services. @param engine - instance owned by the mounting plugin. */
  constructor(ctx: Context, private readonly engine: CoordinateEngine) { super(ctx, 'gisCoordinate') }
  /**
   * @param request - strict bounded 2D point request.
   * @param exec - trusted Host Session execution context; never JSON tool input.
   * @returns complete point result or typed failure without partial points.
   */
  coordinateTransformPoints(request: PointRequest, exec: ExecutionContext): Promise<ObjectValue> {
    return this.engine.coordinateTransformPoints(request, exec)
  }
}
/**
 * Mount the unique Tool owner; registration and execution unwind with this scope.
 * @param ctx - Cordis scope with native Tools and local subprocess provider.
 * @param config - explicit deployment configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime)) throw new CoordinateError('LOCAL_ONLY', 'Coordinate operations require the existing Host local subprocess provider')
  const engine = new CoordinateEngine(ctx.subprocess, config)
  ctx.effect(() => () => engine.dispose())
  await ctx.plugin(CoordinateService, engine)
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'vector.reproject',
    description: 'Transform valid 2D GeoPackage coordinates between EPSG:32654 and EPSG:4326. Returns a new file, input/output hashes and full attribute/geometry QC. Longitude/latitude uses traditional x/y degrees. Results do not certify survey accuracy or scientific validity.',
    parameters: {
      input: { type: 'string', required: true, description: 'Current Session workspace-relative .gpkg path; no traversal or symlinks. Check configured limits first. Up to 128 MiB, 100000 features and 64 MiB total WKB.' },
      layer: { type: 'string', required: true, description: 'Explicit source layer name: letter followed by at most 62 letters, digits or underscores.' },
      output: { type: 'string', required: true, description: 'New Session-relative .gpkg under an existing authorized parent; never overwrite.' },
      targetCrs: { type: 'string', required: true, description: 'EPSG:4326 or EPSG:32654, different from actual source CRS.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const root = exec.agent?.session.header.cwd
      if (!root) throw new CoordinateError('WORKSPACE', 'A native Session workspace is required')
      return engine.reproject(args, { workspaceRoot: root, sessionId: exec.agent.session.id, callId: exec.callId, signal: exec.signal })
    },
  })))
}
