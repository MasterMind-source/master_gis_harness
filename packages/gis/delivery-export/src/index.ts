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
  python: string
  workspaceRoot: string
  maxSourceBytes: number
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
  const [zones, report, styling] = record.inputs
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
  config = Object.freeze({ ...config })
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
          callId: { type: 'string', required: true, description: 'Exact completed producer call ID in this Session.' },
          output: {
            type: 'string',
            required: true,
            description: 'New Session-relative ZIP filename; existing files are never overwritten.',
          },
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
          if (!session || session.id !== exec.agent?.id || !session.header.cwd) fail('SESSION')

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
              const history = await receipts(ctx, scope, signal)
              const record = history.get(args.callId)
              if (link(record.output).path !== args.path) fail('SOURCE_NOT_RECORDED')
              if (
                (record.tool === 'map.export_layout' || record.tool === 'map.produce') &&
                (!Array.isArray(record.inputs) || ![2, 3].includes(record.inputs.length))
              )
                fail('MAP_INPUTS')
              const items = members(
                record,
                kind,
                args.statisticsCallId === undefined ? undefined : history.get(args.statisticsCallId),
                args.styleCallId === undefined ? undefined : history.get(args.styleCallId),
              )
              let validation
              if (args.validationCallId !== undefined) {
                const qc = history.get(args.validationCallId)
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
                current: history.current,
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
