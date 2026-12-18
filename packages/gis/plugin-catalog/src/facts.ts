/** Deterministic GIS facts from the checked worker readback and the published artifact digests. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { nativeFacts } from './native-facts.ts'
import { measurements } from './measurements.ts'
import { auditedProducer } from './capabilities.ts'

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

function compute(raw: unknown) {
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
 * Recompute the measurements before trusting a persisted delivery card.
 * @param value - Parsed durable receipt.
 * @returns Whether all facts, hashes and card text match the bound readback.
 */
export function matchesReceiptV2(value: Record<string, unknown>): boolean {
  if (value.receiptVersion !== 'gis.receipt.v2') return false
  const { workbench, verifiedFacts, deliveryCard, receiptVersion: _version, ...native } = value
  const expected = workbench === undefined ? compute(value) : nativeFacts(native, workbench)
  return !!expected && isDeepStrictEqual(expected, verifiedFacts) && deliveryCard === renderVerifiedFacts(expected)
}
