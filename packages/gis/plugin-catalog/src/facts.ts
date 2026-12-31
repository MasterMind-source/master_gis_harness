/** Deterministic GIS facts from the checked worker readback and the published artifact digests. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { hardwareFacts } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { z } from 'zod'
import { nativeFacts, pluginLifecycleFacts, producerReceiptFacts } from './native-facts.ts'
import { measurements } from './measurements.ts'
import { auditedProducer } from './capabilities.ts'
import { cartographyFacts } from './cartography-facts.ts'

const text = { type: 'string', required: true } as const
/** Required native Tool result fields in addition to the producer's existing worker schema. */
export const receiptV2Fields = {
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  verifiedFacts: { type: 'array', required: true, items: {
    type: 'object', additionalProperties: false, properties: {
      name: text, value: { required: true, oneOf: [{ type: 'number' }, { type: 'boolean' }] },
      unit: text, definition: text, formulaVersion: text, sourceField: text, readbackHash: text,
    },
  } },
  deliveryCard: text,
} as const

/** A named, reproducible measurement from a verified publication. */
export type VerifiedFact = {
  name: string
  value: number | boolean
  unit: string
  definition: string
  formulaVersion: string
  sourceField: string
  readbackHash: string
}

/**
 * Format checked measurements for the delivery card.
 * @param facts - Recomputed producer facts.
 * @returns Fixed-order plain text independent of locale or model prose.
 */
export function renderVerifiedFacts(facts: readonly VerifiedFact[]): string {
  return facts.map((f) => {
    const unit = typeof f.value === 'boolean' ? '' : ' ' + f.unit
    return `${f.name}=${f.value}${unit} (${f.definition})`
  }).join('\n')
}

const artifact = z.object({
  path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.int().positive(),
})
const base = z.object({
  success: z.literal(true), sessionId: z.string().min(1), callId: z.string().min(1),
  tool: z.string(), plugin: z.string(), pluginVersion: z.string(),
  output: artifact.extend({ mediaType: z.string() }),
  qc: z.object({ status: z.literal('PASSED'), readbackPassed: z.literal(true) }),
  execution: z.object({ state: z.literal('completed'), exitCode: z.literal(0).optional(),
    error: z.never().optional(), success: z.literal(true).optional() }),
  error: z.never().optional(), exitCode: z.literal(0).optional(),
  schemaVersion: z.never().optional(), toolVersion: z.never().optional(),
})
const positive = z.int().positive()
const count = z.int().nonnegative()
const extent = z.object({
  operation: z.literal('dsm'), input: artifact,
  grid: z.object({ width: positive, height: positive, resolution: z.number().positive(),
    bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]), crs: z.string().min(1) }),
  qc: z.object({ validCells: positive, nodataCells: count }),
})
const flow = z.object({
  source: artifact, artifacts: z.strictObject({ filled: artifact, conditioned: artifact, direction: artifact,
    accumulation: artifact, boundaryFlags: artifact }),
  qc: z.object({ validCells: positive, potentiallyTruncatedCells: count, edgeCells: count, interiorCells: count }),
})
const basin = z.object({
  source: artifact, artifacts: z.strictObject({ basinMask: artifact, geopackage: artifact, qc: artifact, provenance: artifact }),
  qc: z.object({ basinCells: positive, boundaryTruncated: z.boolean(), networkEdges: count }),
  area: z.object({ basinCells: positive }),
})

const stateIdentity = z.object({
  success: z.literal(true), plugin: z.string(), pluginVersion: z.string(), tool: z.string(),
  callId: z.string().min(1), sessionId: z.string().min(1).nullable(),
})
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const typedMemberSource = z.strictObject({
  sessionId: z.string().min(1), callId: z.string().min(1), tool: z.string().min(1), version: z.string().min(1),
  schema: z.union([z.number(), z.string()]),
  producerQc: z.strictObject({ status: z.string(), readbackPassed: z.boolean().nullable() }),
  recordedPath: z.string().min(1), state: z.literal('VERIFIED'), sha256: digest,
})
const zipEntry = z.strictObject({ packagePath: z.string().min(1), sizeBytes: positive, sha256: digest })
const reportEntry = zipEntry.extend({ mediaType: z.literal('application/json'), role: z.literal('generated-report') })
const spatialEntry = z.strictObject({
  packagePath: z.string(), sha256: digest, role: z.enum(['spatial-data', 'map-image']),
  mediaType: z.enum(['application/geopackage+sqlite3', 'image/png']), sizeBytes: positive,
  crs: z.string().max(4096).regex(/^(?:EPSG:[1-9]\d{0,5}|(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS)\[.+\])$/u)
    .refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f]/u.test(value)),
  source: typedMemberSource,
})
const typedExport = z.object({
  manifestSha256: digest,
  manifest: zipEntry.extend({ role: z.literal('manifest'), mediaType: z.literal('application/json') }),
  members: z.tuple([spatialEntry, spatialEntry], z.union([spatialEntry, reportEntry])).refine(value => value.length <= 9),
})

function typedArchiveReadback(record: Record<string, unknown>, inputs: z.infer<typeof artifact>[]) {
  const parsed = typedExport.safeParse(record)
  if (!parsed.success) return
  const { manifest, manifestSha256, members } = parsed.data
  const entries = members.slice(0, -1)
  const report = members.at(-1)
  if (manifest.packagePath !== 'MANIFEST_SHA256.json' || !report || report.role !== 'generated-report'
    || report.packagePath !== 'report.json' || entries.length !== inputs.length) return
  const artifacts = entries.flatMap((entry, index) => {
    if (entry.role === 'generated-report') return []
    const input = inputs[index]
    const producer = auditedProducer(entry.source.tool)
    const gpkg = entry.role === 'spatial-data'
    if (!input || !producer || producer.artifactKind !== (gpkg ? 'gpkg' : 'png')
      || !producer.permissions.includes('delivery')
      || entry.mediaType !== (gpkg ? 'application/geopackage+sqlite3' : 'image/png')
      || entry.packagePath !== (gpkg ? `data/layer-${index}.gpkg` : `map/image-${index}.png`)
      || entry.sha256 !== input.sha256 || entry.source.sha256 !== input.sha256
      || entry.source.recordedPath !== input.path || entry.sizeBytes !== input.sizeBytes) return []
    const { recordedPath: _path, state: _state, sha256: _hash, ...source } = entry.source
    return [{ member: entry.packagePath, sha256: entry.sha256, producer: source }]
  })
  if (artifacts.length !== inputs.length) return
  const reportBytes = JSON.stringify({ schema: 'gis-delivery-report-v2', independentQc: 'NOT_VERIFIED', artifacts }) + '\n'
  if (report.sizeBytes !== Buffer.byteLength(reportBytes) || report.sha256 !== createHash('sha256').update(reportBytes).digest('hex')) return
  const manifestBytes = JSON.stringify({
    schemaId: 'gis-harness/delivery-manifest', schemaVersion: 2, version: 'bundle-typed-v2', qc: 'unverified',
    completeness: 'COMPLETE', entries: members,
    provenance: { independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' },
    limitations: ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'],
  }) + '\n'
  if (manifest.sizeBytes !== Buffer.byteLength(manifestBytes) || manifest.sha256 !== manifestSha256
    || manifestSha256 !== createHash('sha256').update(manifestBytes).digest('hex')) return
  return parsed.data
}
const packSummary = z.strictObject({
  packId: z.string().min(1), version: z.string().min(1), packDigest: digest,
  kind: z.enum(['symbol-pack', 'rule-pack', 'dataset-profile', 'recipe', 'template']),
})
const generation = { generation: count, activePackCount: count, assetSnapshotDigest: digest }
const mutation = { ...generation, beforeSnapshotDigest: digest.optional(), afterSnapshotDigest: digest.optional() }
const resolved = { source: z.enum(['snapshot', 'builtin']), sha256: digest }
const assets = {
  'gis.asset.activate': z.strictObject({ ...mutation, packId: z.string().min(1) }),
  'gis.asset.rollback': z.strictObject(mutation),
  'gis.asset.install': z.strictObject({
    pack: packSummary.extend({
      schemaVersion: z.literal(1), files: z.array(z.strictObject({ path: z.string().min(1), sha256: digest, size: count })),
    }), fileCount: count,
  }).refine(value => value.fileCount === value.pack.files.length),
  'gis.asset.uninstall': z.strictObject({ packId: z.string().min(1), selector: z.string().nullable(), uninstallConfirmed: z.literal(true) }),
  'gis.asset.list': z.strictObject({
    ...generation, installedPackCount: count, profileCount: count, recipeCount: count, integrityVerified: z.boolean(),
    packs: z.array(packSummary.extend({ installed: z.boolean(), active: z.boolean(), fileCount: count })),
    profiles: z.array(z.strictObject({ ...resolved, profileId: z.string().min(1) })),
    recipes: z.array(z.strictObject({ ...resolved, recipeId: z.string().min(1) })),
  }).refine(value => value.installedPackCount === value.packs.filter(pack => pack.installed).length
    && value.activePackCount === value.packs.filter(pack => pack.active).length
    && value.profileCount === value.profiles.length && value.recipeCount === value.recipes.length),
}

const assetMetrics = {
  generation: ['generation', 'Committed activation generation'],
  activePackCount: ['packs', 'Active pack versions in the selected snapshot'],
  installedPackCount: ['packs', 'Installed pack versions'],
  profileCount: ['profiles', 'Verified dataset profiles'],
  recipeCount: ['recipes', 'Verified processing recipes'],
  fileCount: ['files', 'Files in the installed pack index'],
  integrityVerified: ['1', 'Complete snapshot tree checked'],
  uninstallConfirmed: ['1', 'Selected versions absent from installed and active packs'],
} as const

const hardwareReadback = z.strictObject({
  profile: z.object({
    cpu: z.object({ logicalCores: positive }),
    ram: z.object({ availableMiB: count }),
    broker: z.union([
      z.strictObject({ status: z.enum(['ready', 'busy', 'quarantine_blocked']),
        active: count, quarantined: count, availableRamMiB: count, lockedRamMiB: count })
        .refine(row => row.quarantined <= row.active && (row.active === 0) === (row.lockedRamMiB === 0)
          && row.status === (row.availableRamMiB > 0 ? 'ready' : row.quarantined ? 'quarantine_blocked' : 'busy')),
      z.strictObject({ status: z.literal('uninitialized'), active: z.literal(0), quarantined: z.literal(0),
        availableRamMiB: z.null(), lockedRamMiB: z.literal(0) }),
      z.strictObject({ status: z.literal('read_error'), active: z.null(), quarantined: z.null(),
        availableRamMiB: z.null(), lockedRamMiB: z.null() }),
    ]).optional(), // Earlier v2 receipts predate broker measurements.
    sandbox: z.object({ bwrap: z.boolean(), oci: z.boolean(), gpuPassthrough: z.boolean() }),
    backends: z.record(z.enum(['cuda', 'rocm', 'mps', 'cpu']),
      z.object({ detected: z.boolean(), runnableInSandbox: z.boolean() })),
  }),
  advice: z.looseObject({}),
})

function workflowFacts(raw: Record<string, unknown>) {
  const identity = stateIdentity.extend({ success: z.boolean() }).safeParse(raw)
  const readback = z.record(z.string(), z.json()).safeParse(raw.readback)
  if (!identity.success || !readback.success) return
  const { tool, plugin, pluginVersion, success } = identity.data
  const producer = auditedProducer(tool)
  if (producer?.profile !== 'workflow-dag' || producer.id !== plugin ||
    producer.version !== pluginVersion || producer.receiptVersion !== 2) return
  const revision = positive.safeParse(readback.data.revision)
  if (!success && !z.object({ code: z.string().min(1) }).safeParse(readback.data.diagnostic).success) return
  const text = JSON.stringify([identity.data, readback.data], (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value)
  const readbackHash = createHash('sha256').update(text).digest('hex')
  return [
    { name: 'operationAccepted', value: success, unit: '1', definition: 'Host accepted the workflow operation',
      formulaVersion: '1', sourceField: 'success', readbackHash },
    ...revision.success ? [{
      name: 'workflowRevision', value: revision.data, unit: '1', definition: 'Workflow revision observed by the Host',
      formulaVersion: '1', sourceField: 'readback.revision', readbackHash,
    }] : [],
  ]
}

function stateFacts(raw: Record<string, unknown>) {
  const identity = stateIdentity.safeParse(raw)
  if (!identity.success) return
  const { tool, plugin, pluginVersion } = identity.data
  const producer = auditedProducer(tool)
  if (producer?.id !== plugin || producer.version !== pluginVersion || producer.receiptVersion !== 2) return
  const { success, plugin: _plugin, pluginVersion: _version, tool: _tool, callId, sessionId,
    receiptVersion: _format, verifiedFacts: _facts, deliveryCard: _card, ...readback } = raw
  if (producer.profile === 'hardware-advice') {
    const read = hardwareReadback.safeParse(readback)
    if (!read.success) return
    return hardwareFacts(read.data.profile, createHash('sha256').update(JSON.stringify(readback.profile)).digest('hex'))
  }
  if (producer.profile !== 'asset-registry' || !Object.hasOwn(assets, tool)) return
  if (!assets[tool as keyof typeof assets].safeParse(readback).success) return
  const readbackHash = createHash('sha256').update(JSON.stringify([
    { success, plugin, pluginVersion, tool, callId, sessionId }, readback,
  ])).digest('hex')
  return Object.entries(assetMetrics).flatMap(([name, [unit, definition]]) => {
    const value = readback[name]
    if (typeof value !== 'number' && typeof value !== 'boolean') return []
    return [{ name, value, unit, definition, formulaVersion: '1', sourceField: name, readbackHash }]
  })
}

function compute(raw: unknown) {
  if (raw !== null && typeof raw === 'object' && 'tool' in raw) {
    const profile = auditedProducer(raw.tool)?.profile
    if (profile === 'workflow-dag') return workflowFacts(raw)
    if (profile === 'asset-registry' || profile === 'hardware-advice') return stateFacts(raw)
  }
  const parsed = base.safeParse(raw)
  if (!parsed.success) return
  const identity = parsed.data
  const producer = auditedProducer(identity.tool)
  if (producer?.receiptVersion !== 2 || producer.id !== identity.plugin || producer.version !== identity.pluginVersion) return
  // Zod projects a fixed key order for every hashed object, including bundle members.
  function facts(readback: object, measurements: [string, number | boolean, string, string, string][]) {
    const readbackHash = createHash('sha256').update(JSON.stringify([identity, readback])).digest('hex')
    return measurements.map(([name, value, unit, definition, sourceField]) => ({
      name, value, unit, definition, formulaVersion: '1', sourceField, readbackHash,
    }))
  }
  const record = raw as Record<string, unknown>
  if (record.composite !== undefined || producer.profile === 'archive') {
    const operation = producer.profile === 'archive' ? 'archive' : producer.composite
    if (!operation || record.composite !== operation) return
    const types = {
      ingest: { gpkg: 'application/geopackage+sqlite3', geojson: 'application/geo+json' },
      atlas: { html: 'text/html' }, mcda: { tif: 'image/tiff' }, inundation: { tif: 'image/tiff' },
      transition: { tif: 'image/tiff' }, residual: { json: 'application/json' }, closure: { json: 'application/json' },
      archive: { zip: 'application/zip' },
    }
    if (!Object.entries(types[operation]).some(([ext, mime]) =>
      identity.output.path.endsWith('.' + ext) && identity.output.mediaType === mime)) return
    const inputs = z.array(artifact).min(1).max(32).safeParse(record.inputs)
    const checked = measurements(operation, record.readback)
    if (!inputs.success || !checked) return
    const n = inputs.data.length
    if ((operation === 'atlas' && n !== 2) || (operation === 'transition' && n !== 4)
      || (['closure', 'residual', 'ingest', 'inundation'].includes(operation) && n !== 1)
      || ('criteria' in checked.data && checked.data.criteria !== n)
      || ('crsEpsg' in checked.data && checked.data.crsEpsg !== 4326)) return
    if ('archiveBytes' in checked.data && (checked.data.archiveBytes !== identity.output.sizeBytes
      || checked.data.sourceBytes !== inputs.data.reduce((sum, item) => sum + item.sizeBytes, 0))) return
    if (operation === 'archive') {
      const typedMembers = Array.isArray(record.members) && record.members.some((member: unknown) =>
        member !== null && typeof member === 'object' && Object.hasOwn(member, 'crs'))
      if (record.version === 'bundle-typed-v2' ? !typedArchiveReadback(record, inputs.data) : typedMembers) return
    }
    return facts({ operation, inputs: inputs.data, readback: checked.data }, checked.values)
  }
  if (identity.output.mediaType !== (producer.artifactKind === 'tiff' ? 'image/tiff' : 'application/json')) return
  switch (producer.profile) {
    case 'geoai': {
      if (!/^runs\/[A-Za-z0-9][\w-]{0,63}\/manifest\.json$/.test(identity.output.path)) return
      const parsed = z.strictObject({ fileCount: count.min(5), scriptMetricRows: count }).safeParse(record.readback)
      if (!parsed.success) return
      return facts(parsed.data, [
        ['experimentFiles', parsed.data.fileCount, 'files', 'Hashed experiment files', 'readback.fileCount'],
      ])
    }
    case 'extent': {
      const result = extent.safeParse(raw)
      if (!result.success) return
      const { grid, qc } = result.data
      const [left, bottom, right, top] = grid.bounds
      const width = grid.width * grid.resolution, height = grid.height * grid.resolution
      if (!Number.isFinite(width) || !Number.isFinite(height) || right <= left || top <= bottom ||
        Math.abs(right - left - width) > 1e-8 || Math.abs(top - bottom - height) > 1e-8 ||
        grid.width * grid.height !== qc.validCells + qc.nodataCells) return
      return facts(result.data, [
        ['extentWidthM', width, 'm', 'DSM grid width', 'grid.width * grid.resolution'],
        ['extentHeightM', height, 'm', 'DSM grid height', 'grid.height * grid.resolution'],
      ])
    }
    case 'flow': {
      const result = flow.safeParse(raw)
      if (!result.success) return
      const { validCells, potentiallyTruncatedCells, edgeCells, interiorCells } = result.data.qc
      if (edgeCells + interiorCells !== potentiallyTruncatedCells || potentiallyTruncatedCells > validCells) return
      return facts(result.data, [
        ['potentiallyTruncatedCells', potentiallyTruncatedCells, 'cells', 'Cell or upstream contributor touches grid or NoData boundary', 'qc.potentiallyTruncatedCells'],
        ['edgeCells', edgeCells, 'cells', 'Flagged cells on the outer DEM perimeter', 'qc.edgeCells'],
        ['interiorCells', interiorCells, 'cells', 'Flagged cells inside the DEM perimeter', 'qc.interiorCells'],
      ])
    }
    case 'basin': {
      const result = basin.safeParse(raw)
      if (!result.success) return
      const { qc, area } = result.data
      if (qc.basinCells !== area.basinCells || qc.networkEdges !== qc.basinCells - 1) return
      return facts(result.data, [
        ['selectedBasinTruncated', qc.boundaryTruncated, 'boolean', 'Selected basin contains a boundary-affected cell', 'qc.boundaryTruncated'],
      ])
    }
    default: return
  }
}

/**
 * Bind the published artifact digests to the verified GIS measurements.
 * @param readback - Native result after checking publication hashes.
 * @returns An additive v2 result with a deterministic delivery card.
 */
export function emitReceiptV2<T extends object>(readback: T): T & {
  receiptVersion: 'gis.receipt.v2'
  verifiedFacts: VerifiedFact[]
  deliveryCard: string
} {
  const verifiedFacts = compute(readback)
  if (!verifiedFacts) throw Object.assign(new Error('Invalid GIS readback. Inspect the published artifacts before retrying.'), { code: 'CONTRACT' })
  return { ...readback, receiptVersion: 'gis.receipt.v2', verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
}

/**
 * Verify the v2 card carried by a reviewed native producer and extract its checked file claims.
 * @param value - Native tool result.
 * @param identity - Optional invocation identity supplied by the Host dispatcher.
 * @param readback - Bytes of the separate published file when required by the native format.
 * @returns Verified native facts and artifact claims, or undefined if readback is incomplete or inconsistent.
 */
export function verifiedNativeReceipt(value: Record<string, unknown>, identity?: {
  tool: string
  plugin: string
  sessionId: string
  callId: string
}, readback?: Uint8Array): Pick<NonNullable<ReturnType<typeof producerReceiptFacts>>, 'verifiedFacts' | 'artifacts'> | undefined {
  const checked = producerReceiptFacts(value, identity, readback)
  if (!checked || !isDeepStrictEqual(checked.verifiedFacts, checked.supplied)
    || checked.deliveryCard !== renderVerifiedFacts(checked.verifiedFacts)) return
  return { verifiedFacts: checked.verifiedFacts, artifacts: checked.artifacts }
}

const productionReceipt = z.strictObject({
  tool: z.literal('map.produce_cartography'), plugin: z.literal('gis-map-production'), pluginVersion: z.string(),
  success: z.literal(true), sessionId: base.shape.sessionId, callId: base.shape.callId,
  execution: z.strictObject({ state: z.literal('completed'), exitCode: z.literal(0) }),
  qc: base.shape.qc.strict(),
  output: artifact.extend({
    path: z.string().regex(/^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/production\.json$/u),
    mediaType: z.literal('application/json'),
  }).strict(),
  manifest: z.object({
    schemaVersion: z.literal(1), frameCount: count,
    files: z.array(z.object({ file: z.string(), bytes: positive, sha256: artifact.shape.sha256 })),
    visualQa: z.object({ selectedArtifact: z.object({ file: z.string() }) }).optional(),
  }),
})

function checkedProduction(value: Record<string, unknown>, readback?: Uint8Array) {
  const { verifiedFacts, deliveryCard, receiptVersion, ...native } = value
  const row = productionReceipt.safeParse(native)
  if (!row.success || receiptVersion !== 'gis.receipt.v2'
    || row.data.pluginVersion !== auditedProducer(row.data.tool)?.version) return
  const checked = cartographyFacts(native, row.data.tool, readback)
  if (checked && isDeepStrictEqual(checked.verifiedFacts, verifiedFacts) && checked.deliveryCard === deliveryCard) return row.data
}

/**
 * Recompute the measurements before trusting a persisted delivery card.
 * @param value - Parsed durable receipt.
 * @param readback - Separate native measurements or the actual production.json bytes for cartography.
 * @returns Whether all facts, hashes and card text match the bound readback.
 */
export function matchesReceiptV2(value: Record<string, unknown>, readback?: Uint8Array): boolean {
  if (value.tool === 'map.produce_cartography') return !!checkedProduction(value, readback)
  if (verifiedNativeReceipt(value, undefined, readback)) return true
  if (value.receiptVersion !== 'gis.receipt.v2') return false
  const { workbench, verifiedFacts, deliveryCard, receiptVersion: _version, ...native } = value
  const producer = auditedProducer(native.tool)
  if (workbench === undefined && typeof native.tool === 'string' && producer?.receiptVersion === 2
    && native.plugin === producer.id && native.pluginVersion === producer.version) {
    const checked = cartographyFacts(native, native.tool)
    if (checked) return isDeepStrictEqual(checked.verifiedFacts, verifiedFacts) && checked.deliveryCard === deliveryCard
  }
  const expected = workbench === undefined ? pluginLifecycleFacts(native) ?? compute(value) : nativeFacts(native, workbench, true)
  return !!expected && isDeepStrictEqual(expected, verifiedFacts) && deliveryCard === renderVerifiedFacts(expected)
}

/** The only cartography member eligible for single-file delivery, pending PNG byte checks. */
export interface CartographyLayout {
  readonly path: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly mediaType: 'image/png'
}

/**
 * Resolve the published print layout from an authenticated Session receipt and pinned manifest.
 * @param receipt - Successful producerReceipt result from the invoking Session.
 * @param request - Invoking Session, requested producer call, resolved delivery mode and exact workspace path.
 * @param readback - Authorized bytes of receipt.output.path. Callers retain the pin through publication.
 * @returns The PNG claim to check against the file, or undefined on any mismatch.
 */
export function verifiedCartographyLayout(receipt: Record<string, unknown>, request: {
  sessionId: string
  callId: string
  mode: string
  path: string
}, readback: Uint8Array | undefined): CartographyLayout | undefined {
  const grant = auditedProducer(receipt.tool)?.layoutDelivery
  if (!grant || request.mode !== grant.mode || request.sessionId !== receipt.sessionId || request.callId !== receipt.callId
    || !readback) return
  const checked = checkedProduction(receipt, readback)
  if (!checked) return
  const { manifest, output } = checked
  const path = output.path.slice(0, -'production.json'.length) + grant.file
  if (request.path !== path || !manifest.frameCount || manifest.visualQa?.selectedArtifact.file !== grant.file
    || !manifest.files.some(row => row.file === 'layout.qpt')) return
  const member = manifest.files.find(row => row.file === grant.file)
  if (!member) return
  return { path, sha256: member.sha256, sizeBytes: member.bytes, mediaType: 'image/png' }
}

/** Artifact fields checked by the DAG receipt verifier. Unknown sizes remain null until measured. */
export interface DagReceiptArtifact {
  readonly path: string
  readonly sha256: string
  readonly sizeBytes: number | null
  readonly publicationState: 'reported' | 'published'
}

/** Step fields used for linking and projection. The verifier owns validation of the full scheduler payload. */
export interface DagReceiptStep {
  readonly runId: string
  readonly stepId: string
  readonly itemKey: string
  readonly executionSeq: number
  readonly revision: number
  readonly attempt: number
  readonly toolName: string | null
  readonly stepStatus: 'published' | 'completed'
  readonly dagDigest: string
  readonly receiptDigest: string
  readonly upstreamReceiptDigests: readonly string[]
  readonly outputArtifacts: readonly DagReceiptArtifact[]
  readonly metadata?: unknown
}

/** Host export fields needed by GIS readers, parameterized by the scheduler's complete step type. */
export interface DagReceiptBundle<S extends DagReceiptStep> {
  readonly runId: string
  readonly workflowId: string
  readonly revision: number
  readonly state: string
  readonly dagDigest: string
  /** Portable approved workflow when provided by the Host. Older bundles carry only its digest. */
  readonly dagDefinition?: {
    readonly nodes: readonly {
      nodeId: string
      kind: string
      toolName?: string
      params: Record<string, unknown>
      inputPorts: readonly string[]
    }[]
    readonly edges: readonly { edgeId: string; fromNodeId: string; fromPort: string; toNodeId: string; toPort: string }[]
  }
  readonly receipts: readonly S[]
}

/** The scheduler's step validator, supplied by the Host caller. */
export type DagStepVerifier<S extends DagReceiptStep> = (value: unknown) => value is S

const reductionParents = z.object({
  parentNodeId: z.string().min(1),
  outputs: z.object({ table: z.object({
    rows: z.array(z.object({ itemKey: z.string().min(1), status: z.enum(['completed', 'skipped']) })),
  }) }),
})

/** Refusal to use the supplied DAG evidence. */
export class DagReceiptError extends Error {
  /** @param code - Failure to complete the run, validate a receipt or resolve its parents. */
  constructor(readonly code: 'DAG_RUN_INCOMPLETE' | 'DAG_RECEIPT_INVALID' | 'DAG_PARENT_CHAIN_INVALID') {
    super({
      DAG_RUN_INCOMPLETE: 'Complete the workflow before using the run receipts.',
      DAG_RECEIPT_INVALID: 'Inspect the Host run and its step receipts.',
      DAG_PARENT_CHAIN_INVALID: 'Export the complete parent chain from the Host run.',
    }[code])
    this.name = 'DagReceiptError'
  }
}

/** Check the full payload of every step and its links in Host execution order.
 * @param bundle - Authorized Host export. The Host establishes graph membership and completeness against the approved plan.
 * @param verifyStep - Scheduler verifyStepReceipt implementation.
 * @param signal - Caller lifetime.
 * @returns Detached completed bundle preserving scheduler metadata and the ordered keyed input of each reduction.
 * Throws DagReceiptError for invalid evidence.
 */
export function verifyDagReceiptBundle<S extends DagReceiptStep>(
  bundle: DagReceiptBundle<S>, verifyStep: DagStepVerifier<S>, signal?: AbortSignal,
): DagReceiptBundle<S> & { state: 'completed' } {
  signal?.throwIfAborted()
  const supplied: unknown = bundle
  if (supplied === null || typeof supplied !== 'object') throw new DagReceiptError('DAG_RECEIPT_INVALID')
  if (bundle.state !== 'completed') throw new DagReceiptError('DAG_RUN_INCOMPLETE')
  if (typeof bundle.runId !== 'string' || !bundle.runId || typeof bundle.workflowId !== 'string' || !bundle.workflowId
    || !positive.safeParse(bundle.revision).success || !digest.safeParse(bundle.dagDigest).success
    || !Array.isArray(bundle.receipts) || !bundle.receipts.length) throw new DagReceiptError('DAG_RECEIPT_INVALID')

  const { runId, workflowId, revision, dagDigest } = bundle
  const receipts: S[] = []
  const seen = new Map<string, S>()
  const byStep = new Map<string, Map<string, S>>()
  const revisions = new Map([[revision, dagDigest]])
  let lastSequence = 0
  for (const value of bundle.receipts) {
    signal?.throwIfAborted()
    if (!verifyStep(value) || value.stepStatus !== 'completed' || value.runId !== runId || value.revision > revision
      || value.executionSeq <= lastSequence || seen.has(value.receiptDigest)
      || byStep.get(value.stepId)?.has(value.itemKey)
      || new Set(value.outputArtifacts.map(file => file.path)).size !== value.outputArtifacts.length) {
      throw new DagReceiptError('DAG_RECEIPT_INVALID')
    }
    const graph = revisions.get(value.revision)
    if (graph !== undefined && graph !== value.dagDigest) throw new DagReceiptError('DAG_RECEIPT_INVALID')
    revisions.set(value.revision, value.dagDigest)
    const metadata = value.metadata
    const collection = metadata && typeof metadata === 'object' && 'collectedFrom' in metadata ? metadata.collectedFrom : undefined
    const reduce = metadata && typeof metadata === 'object' && 'reduce' in metadata ? metadata.reduce : undefined
    const parsed = reduce === undefined ? undefined : reductionParents.safeParse(reduce)
    if (parsed && !parsed.success) throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
    const reduction = parsed?.data
    const keys = reduction?.outputs.table.rows.filter(row => row.status === 'completed').map(row => row.itemKey)
    const collect = reduction?.parentNodeId ?? collection
    if ((collection !== undefined && collection !== collect) ||
      (collect !== undefined && (typeof collect !== 'string' || value.itemKey !== '' || value.toolName !== null))) {
      throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
    }
    const parentSteps = new Set<string>()
    const collected = new Set<string>()
    for (const hash of value.upstreamReceiptDigests) {
      const parent = seen.get(hash)
      if (!parent || parent.revision > value.revision || parent.stepId === value.stepId) {
        throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
      }
      if (parent.stepId === collect) {
        if (parent.itemKey === '' || collected.has(hash) || (keys && parent.itemKey !== keys[collected.size])) {
          throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
        }
        collected.add(hash)
        continue
      }
      const items = byStep.get(parent.stepId)
      if (parentSteps.has(parent.stepId) || parent !== (items?.get(value.itemKey) ?? items?.get(''))) {
        throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
      }
      parentSteps.add(parent.stepId)
    }
    if (typeof collect === 'string' && (parentSteps.size || collected.size !== (byStep.get(collect)?.size ?? 0) ||
      (keys ? collected.size !== keys.length : collected.size === 0))) {
      throw new DagReceiptError('DAG_PARENT_CHAIN_INVALID')
    }
    const step = structuredClone(value)
    receipts.push(step)
    seen.set(step.receiptDigest, step)
    const items = byStep.get(step.stepId) ?? new Map<string, S>()
    items.set(step.itemKey, step)
    byStep.set(step.stepId, items)
    lastSequence = step.executionSeq
  }
  return { runId, workflowId, revision, dagDigest, state: 'completed', receipts,
    ...(bundle.dagDefinition && { dagDefinition: structuredClone(bundle.dagDefinition) }) }
}

/** Step measurements available directly from the completed DAG ledger. */
export type DagStepFacts<S extends DagReceiptStep> = { receipt: S; facts: VerifiedFact[] }

/** Derive step facts from completed Host receipts without reading Session events.
 * @param bundle - Authorized Host export.
 * @param verifyStep - Scheduler verifyStepReceipt implementation.
 * @param signal - Caller lifetime.
 * @returns Run identity and ordered step facts bound to their receipt digests. Invalid evidence throws DagReceiptError.
 */
export function extractDagStepFacts<S extends DagReceiptStep>(
  bundle: DagReceiptBundle<S>, verifyStep: DagStepVerifier<S>, signal?: AbortSignal,
): { runId: string; workflowId: string; revision: number; state: 'completed'; dagDigest: string; steps: DagStepFacts<S>[] } {
  const { receipts, ...run } = verifyDagReceiptBundle(bundle, verifyStep, signal)
  const steps: DagStepFacts<S>[] = receipts.map((receipt) => {
    signal?.throwIfAborted()
    const facts: VerifiedFact[] = [
      { name: 'stepCompleted', value: true, unit: '1', definition: 'Host completed this workflow step',
        sourceField: 'stepStatus', formulaVersion: '1', readbackHash: receipt.receiptDigest },
      { name: 'outputArtifactCount', value: receipt.outputArtifacts.length, unit: 'files', definition: 'Files recorded by this step',
        sourceField: 'outputArtifacts.length', formulaVersion: '1', readbackHash: receipt.receiptDigest },
    ]
    return { receipt, facts }
  })
  return { ...run, steps }
}
