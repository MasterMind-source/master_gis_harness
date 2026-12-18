/** Export one authorized recorded GIS artifact with bounded lineage and QC. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ExportError, fail, object, receipts } from './receipt.ts'
import { pinRoot } from './pinned.ts'
import { deliver } from './delivery.ts'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session-persistence'
import z from '@deepseek-ai/schemastery'
import { isAbsolute } from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'

/** Local Linux delivery policy. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum source bytes allowed by the deployment. */
  maxSourceBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
/** Explicit host settings. */
export const Config = z.object({
  python: z.string().required(),
  workspaceRoot: z.string().required(),
  maxSourceBytes: z.number().required(),
  timeoutMs: z.number().required(),
})
/** Logical plugin identity. */
export const name = 'gis-delivery-export'
/** Native providers only. */
export const inject = ['tools', 'subprocess', 'workspaceFiles', 'fs', 'sandboxPolicy', 'sessionPersistence']
const artifacts = {
  gpkg: { packagePath: 'data/source.gpkg', mediaType: 'application/geopackage+sqlite3' },
  png: { packagePath: 'map/map.png', mediaType: 'image/png' },
} as const
type ArtifactKind = keyof typeof artifacts
function artifactKind(path: string): ArtifactKind {
  if (/\.gpkg$/i.test(path)) return 'gpkg'
  if (/\.png$/i.test(path)) return 'png'
  return fail('PATH')
}

type Receipt = Record<string, unknown>
function link(raw: unknown) {
  const entry = object(raw)
  if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256))
    fail('RECEIPT_LINK')
  return { path: entry.path, sha256: entry.sha256, size: entry.sizeBytes }
}
function match(a: unknown, b: unknown): void {
  const left = link(a),
    right = link(b)
  if (left.path !== right.path || left.sha256 !== right.sha256) fail('COMPANION_MISMATCH')
}
function source(record: Receipt) {
  const qc = object(record.qc)
  return {
    sessionId: String(record.sessionId),
    callId: String(record.callId),
    tool: String(record.tool),
    version: String(record.pluginVersion ?? object(record.backend).version),
    schema: record.schemaVersion ?? 1,
    producerQc: {
      status: typeof qc.status === 'string' ? qc.status.slice(0, 80) : 'UNKNOWN',
      readbackPassed: typeof qc.readbackPassed === 'boolean' ? qc.readbackPassed : null,
    },
  }
}
function members(record: Receipt, kind: ArtifactKind, stats?: Receipt, style?: Receipt) {
  const primary = { ...link(record.output), ...artifacts[kind], source: source(record), role: 'recorded-artifact' }
  if (
    kind === 'png'
      ? record.tool !== 'map.export_layout' && record.tool !== 'map.produce'
      : ![
        'dataset.attributes.clean',
        'vector.geometry.repair',
        'vector.geometry.simplify',
        'vector.reproject',
        'vector.overlay.intersection',
        'vector.overlay.union',
        'vector.overlay.difference',
        'vector.overlay.erase',
        'spatial.relate',
      ].includes(primary.source.tool)
  )
    fail('PRODUCER')
  if (!stats || !style) return [primary]
  if (
    record.tool !== 'map.export_layout' ||
    stats.tool !== 'raster.zonal_statistics' ||
    style.tool !== 'map.create_style' ||
    !Array.isArray(record.inputs) ||
    record.inputs.length !== 3
  )
    fail('MAP_INPUTS')
  const inputs: readonly unknown[] = record.inputs
  const [zones, report, styling] = inputs
  match(zones, stats.zones)
  match(report, stats.output)
  match(styling, style.output)
  if (!/\.gpkg$/i.test(link(zones).path) || !/\.json$/i.test(link(report).path) || !/\.json$/i.test(link(styling).path))
    fail('MAP_INPUTS')
  return [
    primary,
    {
      ...link(zones),
      source: source(stats),
      mediaType: artifacts.gpkg.mediaType,
      role: 'recorded-input',
      packagePath: 'data/zones.gpkg',
    },
    {
      ...link(report),
      source: source(stats),
      mediaType: 'application/json',
      role: 'recorded-artifact',
      packagePath: 'data/zonal-statistics.json',
    },
    {
      ...link(styling),
      source: source(style),
      mediaType: 'application/json',
      role: 'recorded-artifact',
      packagePath: 'map/style.json',
    },
  ]
}

/** Register only the Native export Tool. @param ctx - Host providers. @param config - bounded local runtime settings. */
export function apply(ctx: Context, config: Config): void {
  const cwd = config.workspaceRoot
  if (
    !(ctx.subprocess instanceof LocalSubprocessRuntime) ||
    !isAbsolute(config.python) ||
    !Number.isSafeInteger(config.maxSourceBytes) ||
    config.maxSourceBytes < 1 ||
    config.maxSourceBytes > 512 * 2 ** 20 ||
    !Number.isSafeInteger(config.timeoutMs) ||
    config.timeoutMs < 1 ||
    config.timeoutMs > 120000 ||
    process.platform !== 'linux' ||
    cwd === '/' ||
    realpathSync(cwd) !== cwd
  )
    fail('CONFIG')
  const deployment = lstatSync(cwd, { bigint: true })
  if (!deployment.isDirectory()) fail('CONFIG')
  config = Object.freeze(Object.assign({}, config))
  const lifetime = new AbortController(),
    active = new Set<Promise<unknown>>()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([...active])
  })
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'gis.delivery.export',
        description:
          'Export a versioned Session GeoPackage or map PNG. Supply both companion IDs for a thematic ZIP. ' +
          'Byte integrity only, independent QC unverified.',
        parameters: {
          path: {
            type: 'string',
            required: true,
            description: 'Exact recorded Session-relative .gpkg or .png output path.',
          },
          callId: { type: 'string', required: true, description: 'Exact completed producer call ID in the primary source Session.' },
          output: {
            type: 'string',
            required: true,
            description: 'New Session-relative ZIP filename; existing files are never overwritten.',
          },
          mode: { type: 'string', enum: ['single-v1', 'png-multi-v1', 'bundle-mixed-v1'],
            description: 'Mixed mode requires a primary GeoPackage and mapCallId. Otherwise inferred from companions.' },
          mapCallId: { type: 'string', description: 'Mixed mode PNG producer call, defaults to invoking Session.' },
          mapSessionId: { type: 'string', description: 'Optional explicit PNG source Session for mixed mode.' },
          sourceSessionId: { type: 'string', description: 'Primary source Session, defaults to invoking Session.' },
          project: { type: 'string', description: 'Authorized project Workspace ID for foreign outputs.' },
          projectRevision: { type: 'integer', description: 'Current project revision from project.query.' },
          sourceRevision: { type: 'string', description: 'Foreign Session revision digest returned by project.associate.' },
          validationCallId: {
            type: 'string',
            description: 'GeoPackage only. Exact completed dataset.schema_validate call ID to include its recorded summary.',
          },
          statisticsCallId: { type: 'string', description: 'PNG only. Exact completed raster.zonal_statistics call ID.' },
          styleCallId: { type: 'string', description: 'PNG only. Exact completed map.create_style call ID.' },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
          const session = exec.agent?.session
          if (!session || session.id !== exec.agent.id || !session.header.cwd) fail('SESSION')

          const deadline = performance.now() + config.timeoutMs
          const timer = AbortSignal.timeout(config.timeoutMs)
          const signal = AbortSignal.any([exec.signal, lifetime.signal, timer])
          const tick = () => {
            if (timer.aborted || performance.now() >= deadline) fail('TIMEOUT')
            if (signal.aborted) fail('CANCELLED')
          }
          const policy = () => {
            tick()
            const p = ctx.sandboxPolicy.resolve({ session })
            if (
              session.header.cwd !== cwd ||
              p.workspaceRoot !== cwd ||
              (p.mode !== 'workspace-write' && p.mode !== 'danger-full-access') ||
              (p.sessionId !== undefined && p.sessionId !== session.id) ||
              p.additionalWritableRoots?.some((root: string) => root.startsWith(cwd + '/'))
            )
              fail('WRITE_PERMISSION')
          }
          const scope: WorkspaceFileScope = { sessionId: session.id, workspaceRoot: cwd }
          const pending = (async () => {
            policy()
            if (!/^[A-Za-z][A-Za-z0-9_-]{0,80}\.zip$/.test(args.output)) fail('PATH')
            const kind = artifactKind(args.path)
            if (
              (kind === 'png' && args.validationCallId !== undefined) ||
              (args.statisticsCallId === undefined) !== (args.styleCallId === undefined) ||
              (kind !== 'png' && args.statisticsCallId !== undefined)
            )
              fail('COMPANION')
            const root = await pinRoot(cwd)
            try {
              const info = await root.stat({ bigint: true })
              if (info.dev !== deployment.dev || info.ino !== deployment.ino) fail('ROOT_CHANGED')
              const mixed = args.mode === 'bundle-mixed-v1'
              const inferred = args.statisticsCallId === undefined ? 'single-v1' : 'png-multi-v1'
              if ((mixed && (kind !== 'gpkg' || !args.mapCallId || args.validationCallId !== undefined)) ||
                (!mixed && (args.mapCallId !== undefined || args.mapSessionId !== undefined ||
                  (!Object.is(args.mode, undefined) && !Object.is(args.mode, inferred))))) fail('COMPANION')

              const primary = args.sourceSessionId ?? session.id
              const mapSession = args.mapSessionId ?? session.id
              const foreign = [primary, mapSession].some(id => id !== session.id)
              if (!foreign && (args.project !== undefined || args.projectRevision !== undefined ||
                args.sourceRevision !== undefined)) fail('SESSION')
              if (foreign && (args.statisticsCallId !== undefined || args.validationCallId !== undefined ||
                (primary !== session.id && mapSession !== session.id && primary !== mapSession))) fail('COMPANION')

              // A reference cannot authorize itself. Reopen native history and recheck grants before publication.
              const checks: (() => Promise<void>)[] = []
              const read = async (sessionId: string, callId: string) => {
                const { project, projectRevision, sourceRevision } = args
                const cross = sessionId !== session.id
                let revision: string | undefined
                let original: string | undefined
                const load = async () => {
                  let grant
                  if (cross) {
                    if (!project || !sourceRevision || typeof projectRevision !== 'number' ||
                      !Number.isSafeInteger(projectRevision)) fail('SESSION')
                    grant = await ctx.serial('gis/authorize-receipt-v1', { ...exec, signal },
                      { project, projectRevision, sourceRevision, sessionId, callId })
                    if (!grant) fail('SESSION')
                  }
                  const history = await receipts(ctx, { ...scope, sessionId: sessionId as typeof session.id }, signal)
                  if ((cross && history.revision !== sourceRevision) ||
                    (revision !== undefined && revision !== history.revision)) fail('SESSION_CHANGED')
                  revision = history.revision
                  const value = history.get(callId)
                  if (grant) match(value.output, grant)
                  const raw = JSON.stringify(value)
                  if (original !== undefined && original !== raw) fail('SESSION_CHANGED')
                  original = raw
                  await history.current()
                  return value
                }
                const value = await load()
                checks.push(async () => { await load() })
                return value
              }
              const record = await read(primary, args.callId)
              if (link(record.output).path !== args.path) fail('SOURCE_NOT_RECORDED')
              if (
                (record.tool === 'map.export_layout' || record.tool === 'map.produce') &&
                (!Array.isArray(record.inputs) || ![2, 3].includes(record.inputs.length))
              )
                fail('MAP_INPUTS')
              const items = members(
                record,
                kind,
                args.statisticsCallId === undefined ? undefined : await read(primary, args.statisticsCallId),
                args.styleCallId === undefined ? undefined : await read(primary, args.styleCallId),
              )
              if (mixed && args.mapCallId) {
                const map = await read(mapSession, args.mapCallId)
                if (artifactKind(link(map.output).path) !== 'png') fail('PATH')
                items.push(...members(map, 'png'))
              }
              let validation
              if (args.validationCallId !== undefined) {
                const qc = await read(primary, args.validationCallId)
                if (qc.tool !== 'dataset.schema_validate') fail('QC_NOT_TRUSTED')
                match(qc.source, record.output)
                if (qc.validationStatus !== 'passed' && qc.validationStatus !== 'failed') fail('QC_NOT_TRUSTED')
                validation = { ...source(qc), outcome: 'RECORDED', status: qc.validationStatus }
              }
              const result = await deliver(ctx, config, {
                session,
                root,
                scope,
                signal,
                policy,
                tick,
                deadline,
                current: async () => { for (const check of checks) await check() },
                mixed,
                items,
                validation,
                output: args.output,
              })
              return {
                success: true,
                sessionId: session.id,
                callId: exec.callId,
                tool: 'gis.delivery.export',
                ...result,
                source: { path: args.path, sha256: link(record.output).sha256 },
                qc: {
                  packaging: 'PASS',
                  byteIntegrity: 'PASS',
                  producerQc: record.qc ? 'RECORDED' : 'UNKNOWN',
                  independentQc: 'NOT_VERIFIED',
                  scientificCertification: 'NOT_VERIFIED',
                },
              }
            } finally {
              await root.close()
            }
          })()
          active.add(pending)
          try {
            return await pending
          } catch (error) {
            if (error instanceof ExportError) throw error
            tick()
            return fail('UNAVAILABLE')
          } finally {
            active.delete(pending)
          }
        },
      }),
    ),
  )
}
