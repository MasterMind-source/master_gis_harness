/** Export authorized recorded GIS artifacts with bounded lineage and QC. */
import { emitReceiptV2, verifiedCartographyLayout } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { auditedProducer } from '@deepseek-ai/dsh-gis-workbench-policy'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ExportError, fail, object, receipts } from './receipt.ts'
import { deliver, readProductionManifest } from './delivery.ts'
import { artifacts, bundle, chartArtifact, checkLegacySources, typedMember, type Item } from './bundle.ts'

import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session-persistence'
import z from '@deepseek-ai/schemastery'
import { deliveryOperation } from './operation.ts'

export { workflowContract, resourceBudget } from './bundle.ts'
export { verifyDagDelivery, verifyDagRunDelivery, type ReadDagArtifact } from './receipt.ts'
export { exportEngineeringDelivery, type EngineeringDeliveryRequest } from './engineering.ts'
export { exportResearchRoCrate, type ResearchRoCrateRequest, type ResearchRoCrateResult, type ResearchBatchSummary } from './ro-crate.ts'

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
export const inject = ['tools', 'workspaceFiles', 'fs', 'sandboxPolicy', 'sessionPersistence']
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
function members(record: Receipt, kind: ArtifactKind, stats?: Receipt, style?: Receipt): Item[] {
  const primary: Item = { ...link(record.output), ...artifacts[kind], source: source(record), role: 'recorded-artifact' }
  const producer = auditedProducer(record.tool)
  if (producer?.artifactKind !== kind || !producer.permissions.includes('delivery')) fail('PRODUCER')
  if (kind === 'png' && (!Array.isArray(record.inputs) || ![2, 3].includes(record.inputs.length))) fail('MAP_INPUTS')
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

function chartMember(record: Receipt, path: string, version: string): Item {
  const outputs: readonly unknown[] = Array.isArray(record.outputs) ? record.outputs : []
  const [artifact, duplicate] = outputs.map(object).filter(output => output.path === path)
  if (!artifact || duplicate) fail('SOURCE_NOT_RECORDED')
  if (artifact.format !== 'png' || artifact.mediaType !== chartArtifact.mediaType) fail('ARTIFACT_METADATA')
  return { ...link(artifact), ...chartArtifact, source: { ...source(record), version, schema: record.schema_id } }
}

function spatialMember(record: Receipt, index: number): Item {
  const output = object(record.output)
  const kind = artifactKind(link(output).path)
  const [entry] = members(record, kind)
  const epsg = object(record.readback).crsEpsg as number | undefined
  const declarations = kind === 'png'
    ? [output.crs, object(record.map).crs, object(record.layout).crs]
    : [output.crs, epsg === undefined ? undefined : `EPSG:${String(epsg)}`]
  const declared = new Set(declarations.filter(value => value !== undefined))
  if (declared.size !== 1) fail('ARTIFACT_METADATA')
  const metadata = typedMember(kind, index, declared.values().next().value, output.mediaType)
  if (!entry || !metadata) fail('ARTIFACT_METADATA')
  return { ...entry, ...metadata }
}

/** Register the native export tool. Sandbox refusals use the same delivery codes as local input and destination checks.
 * @param ctx - Host providers.
 * @param config - Bounded local runtime settings.
 */
export function apply(ctx: Context, config: Config): void {
  const operation = deliveryOperation(ctx, config)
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
          'Export recorded GeoPackages, map PNGs and single chart PNGs from the invoking Session. ' +
          'Use bundle-typed-v2 for multiple CRS-declared spatial artifacts. ' +
          'Byte integrity only, independent QC unverified.',
        parameters: {
          path: {
            type: 'string',
            required: true,
            description: 'Exact recorded Session-relative .gpkg or .png path, including a chart PNG from outputs.',
          },
          callId: { type: 'string', required: true, description: 'Exact completed producer call ID in the primary source Session.' },
          output: {
            type: 'string',
            required: true,
            description: 'New Session-relative ZIP filename; existing files are never overwritten.',
          },
          mode: { type: 'string', enum: ['single-v1', 'png-multi-v1', 'bundle-mixed-v1', 'bundle-typed-v2'],
            description: 'Use bundle-typed-v2 with additionalCallIds or bundle-mixed-v1 with a GeoPackage and mapCallId. ' +
              'Single and thematic modes are inferred.' },
          additionalCallIds: { type: 'array', items: { type: 'string' },
            description: 'Typed mode only. One to seven additional producer calls from the primary Session, in order.' },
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

          const attempt = operation.start(session, AbortSignal.any([exec.signal, lifetime.signal]))
          const { policy, scope, signal, tick } = attempt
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
            {
              const typed = args.mode === 'bundle-typed-v2'
              const additional = args.additionalCallIds
              if (typed ? (!additional || additional.length < 1 || additional.length > 7 ||
                new Set([args.callId, ...additional]).size !== 1 + additional.length ||
                args.validationCallId !== undefined || args.statisticsCallId !== undefined) : additional !== undefined)
                fail('COMPANION')
              const mixed = args.mode === 'bundle-mixed-v1'
              const inferred = args.statisticsCallId === undefined ? 'single-v1' : 'png-multi-v1'
              if ((mixed && (kind !== 'gpkg' || !args.mapCallId || args.validationCallId !== undefined)) ||
                (!mixed && (args.mapCallId !== undefined || args.mapSessionId !== undefined ||
                  (!typed && !Object.is(args.mode, undefined) && !Object.is(args.mode, inferred))))) fail('COMPANION')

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
                  if (!value || (cross && value.tool === 'map.produce_cartography')) fail('PRODUCER')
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
              const producer = auditedProducer(record.tool)
              let selected: Item | undefined
              let production: Awaited<ReturnType<typeof readProductionManifest>> | undefined
              if (record.tool === 'map.produce_cartography') {
                const mode = args.mode ?? inferred
                if (mode !== 'single-v1') fail('COMPANION')
                if (kind !== 'png' || record.sessionId !== session.id || record.callId !== args.callId) fail('PRODUCER')
                production = await readProductionManifest(ctx, scope, signal, link(record.output))
                const layout = verifiedCartographyLayout(record, {
                  sessionId: session.id, callId: args.callId, mode, path: args.path,
                }, production.bytes)
                if (!layout) fail('SOURCE_NOT_RECORDED')
                selected = {
                  ...link(layout), ...artifacts.png, role: 'map-image',
                  source: { ...source(record), schema: record.receiptVersion },
                }
              } else if (producer?.profile === 'map-chart') {
                if (typed || mixed || args.statisticsCallId !== undefined) fail('COMPANION')
                if (producer.artifactKind !== kind || !producer.version) fail('PRODUCER')
                selected = chartMember(record, args.path, producer.version)
              }
              const recordedOutput = selected ?? link(record.output)
              if (recordedOutput.path !== args.path) fail('SOURCE_NOT_RECORDED')
              const items = selected ? [selected] : typed ? [spatialMember(record, 0)] : members(
                record,
                kind,
                args.statisticsCallId === undefined ? undefined : await read(primary, args.statisticsCallId),
                args.styleCallId === undefined ? undefined : await read(primary, args.styleCallId),
              )
              if (typed && additional) {
                for (const id of additional) items.push(spatialMember(await read(primary, id), items.length))
              }
              if (mixed && args.mapCallId) {
                const map = await read(mapSession, args.mapCallId)
                if (artifactKind(link(map.output).path) !== 'png') fail('PATH')
                items.push(...members(map, 'png'))
              }
              let validation: object | undefined
              if (args.validationCallId !== undefined) {
                const qc = await read(primary, args.validationCallId)
                if (qc.tool !== 'dataset.schema_validate') fail('QC_NOT_TRUSTED')
                match(qc.source, record.output)
                if (qc.validationStatus !== 'passed' && qc.validationStatus !== 'failed') fail('QC_NOT_TRUSTED')
                validation = { ...source(qc), outcome: 'RECORDED', status: qc.validationStatus }
              }
              const result = await deliver(ctx, operation.config, {
                ...attempt,
                ...(production && { productionManifest: production.pin }),
                current: async () => { for (const check of checks) await check() },
                items,
                output: args.output,
                async plan(entries, task) {
                  await checkLegacySources(entries, task.input, attempt)
                  return bundle([...entries], typed ? 'typed' : mixed ? 'mixed' : 'legacy', validation)
                },
              })
              return emitReceiptV2({
                plugin: 'gis-delivery-export', pluginVersion: '0.2.0', composite: 'archive',
                readback: { sourceBytes: result.usage.sourceBytes, archiveBytes: result.output.sizeBytes },
                execution: { state: 'completed' },
                success: true,
                sessionId: session.id,
                callId: exec.callId,
                tool: 'gis.delivery.export',
                ...result,
                source: { path: args.path, sha256: recordedOutput.sha256 },
                qc: {
                  status: 'PASSED', readbackPassed: true, packaging: 'PASS',
                  byteIntegrity: 'PASS',
                  producerQc: record.qc ? 'RECORDED' : 'UNKNOWN',
                  independentQc: 'NOT_VERIFIED',
                  scientificCertification: 'NOT_VERIFIED',
                },
              })
            }
          })()
          active.add(pending)
          try {
            return await pending
          } catch (error) {
            if (error instanceof ExportError || error instanceof SandboxError && error.diagnostic) throw error
            tick()
            if (error instanceof SandboxError) {
              if (error.code === 'APPROVAL_DIGEST_MISMATCH' || error.code === 'INPUT_CHANGED') fail('SOURCE_CHANGED')
              if (error.code === 'INVALID_DATABASE') fail('GPKG_FORMAT')
              if (error.code === 'OUTPUT_EXISTS') fail('OUTPUT_EXISTS')
              throw error
            }
            return fail('UNAVAILABLE')
          } finally {
            active.delete(pending)
          }
        },
      }),
    ),
  )
}
