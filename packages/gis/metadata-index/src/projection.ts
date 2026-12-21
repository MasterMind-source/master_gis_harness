/** Whitelisted metadata projections; producer images, attributes and diagnostics are never indexed. */
import { z } from 'zod'
import { IndexError, type ScientificDiscovery } from './source.ts'
const text = z.string().max(16384)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const bbox = z.array(z.number()).length(4)
const pair = z.array(z.number()).length(2)
const field = z.object({ name: z.string().min(1).max(128), type: z.string().min(1).max(64), nullable: z.boolean() }).strict()
const knownCrs = (value: string | null | undefined): string | null => !value || value.toLowerCase() === 'unknown' ? null : value
const preview = z.object({
  path: z.string().max(4096), sha256: hash, format: z.enum(['GeoTIFF', 'GPKG', 'PNG', 'JPEG']),
  layers: z.array(z.object({ name: z.string().min(1).max(1024), crs: text, featureCount: count.nullable() })).max(8),
  bbox: bbox.optional(), dimensions: z.array(count).length(2).optional(), bandCount: count.optional(),
  crs: text.nullable().optional(), range: pair.nullable().optional(), resolution: pair.nullable().optional(),
  noData: z.union([z.number(), z.enum(['nan', 'inf', '-inf'])]).nullable().optional(),
  scienceStatus: z.string().max(128).optional(), verticalDatum: z.string().min(1).max(128).optional(),
  source: z.object({ sessionId: z.string().max(256), callId: z.string().max(256).nullable(), qc: z.string().max(8192).nullable() }),
})
const validation = z.object({
  success: z.literal(true), tool: z.literal('dataset.schema_validate'),
  source: z.object({ path: z.string().max(512), layer: z.string().max(128), sha256: hash }),
  sessionId: z.string().max(256), callId: z.string().max(256), pluginVersion: z.string().max(64),
  schemaReport: z.object({
    checkedFeatures: count.max(2000), fields: z.array(field).max(128), crs: text, geometryType: z.string().max(128),
    fieldFindings: z.array(z.object({ kind: z.enum(['missing_or_type', 'crs_mismatch', 'nullability']) })).max(256),
    geometryFindings: z.array(z.object({ kind: z.enum(['layer_type', 'empty_or_dimension']) })).max(101),
    ruleCounts: z.array(z.object({ failed: count.max(2000) })).max(128),
  }),
  validationStatus: z.enum(['passed', 'failed']), engine: z.object({ gdal: z.string().max(64) }),
})
const axisRange = z.union([z.tuple([z.number(), z.number()]).refine(([min, max]) => min <= max), z.literal('unknown')])
const coordinate = z.strictObject({ name: z.string().min(1).max(256), extent: axisRange,
  units: z.string().max(256).nullable(), calendar: z.string().max(64).nullable() })
const dimension = z.strictObject({ name: z.string().max(256).nullable(), size: count })
const scientific = z.strictObject({
  storage: z.enum(['netcdf4', 'cdf-1', 'cdf-2', 'cdf-5', 'hdf5', 'zarr-v2', 'zarr-v3']),
  variables: z.array(z.strictObject({ name: z.string().min(1).max(256), dtype: z.string().min(1).max(64), crs: text.nullable(),
    dimensions: z.array(dimension).max(8),
    axes: z.strictObject({ X: coordinate.nullable(), Y: coordinate.nullable(), T: coordinate.nullable() }) })).max(512),
})
const geoparquet = z.strictObject({
  name: z.string().min(1).max(256), crs: text.nullable(), featureCount: count, geometryType: z.string().max(128).nullable(),
  extent: z.tuple([z.number(), z.number(), z.number(), z.number()])
    .refine(([west, south, east, north]) => west <= east && south <= north).nullable(),
  fields: z.array(field).max(512),
}).refine(value => value.extent === null || value.crs !== null)

/** Bounded scientific container facts and per-variable coordinate ranges in CRS or declared CF units. */
export type ScientificMetadata = z.infer<typeof scientific>

/** One bounded source-bound producer observation; diagnostics and feature values are excluded. */
export interface Projection {
  path: string
  sourceHash: string | null
  discoveryVersion?: string
  scientific?: ScientificMetadata
  format: string
  layers: { name: string; crs: string | null; featureCount: { value: number | null; scope: 'exact' | 'unknown' }; fields: z.infer<typeof field>[] | null; geometryType: string | null }[]
  extent: { value: number[] | null; scope: 'reported' | 'unknown' }
  raster: { dimensions: number[]; bandCount: number; crs: string | null; resolution: number[] | null; noData: number | string | null; verticalDatum?: string; range: { value: number[] | null; scope: 'sampled' | 'unknown'; description: string } } | null
  missing: string[]
  producer: { plugin: string; version: string | null; backendVersion: string | null; method: string; acquisition: 'direct-host-service'; sessionId: string; callId: string | null; qc: string | null }
  validation: { validationStatus: 'passed' | 'failed'; fieldFindings: number; geometryFindings: number; failedRules: number; kinds: string[] } | null
  scienceStatus: string
}
/** Combined facts with independently attributed producer observations for the same exact source hash. */
export interface Metadata extends Omit<Projection, 'producer' | 'validation'> { projections: Projection[] }
/** @param raw - Return value from a trusted preview service invocation. @param path - Requested relative file.
 * @param sessionId - Authorized native Session. @returns Bounded facts without an asserted native receipt. */
export function projectPreview(raw: unknown, path: string, sessionId: string): Projection {
  const p = preview.safeParse(raw)
  if (!p.success) throw new IndexError('INVALID_PRODUCER_RESULT')
  const v = p.data
  if (v.source.sessionId !== sessionId || new Set(v.layers.map(l => l.name)).size !== v.layers.length) throw new IndexError('INVALID_PRODUCER_RESULT')
  const raster = v.format === 'GeoTIFF'
  if (raster && (!v.dimensions || v.dimensions.some(n => n < 1) || !v.bandCount || v.bandCount > 32)) throw new IndexError('INVALID_PRODUCER_RESULT')
  return { path, sourceHash: v.sha256, format: v.format,
    layers: v.layers.map(l => ({ name: l.name, crs: knownCrs(l.crs), featureCount: { value: l.featureCount, scope: l.featureCount === null ? 'unknown' : 'exact' }, fields: null, geometryType: null })),
    extent: { value: v.bbox ?? null, scope: v.bbox ? 'reported' : 'unknown' },
    raster: raster && v.dimensions && v.bandCount ? {
      dimensions: v.dimensions, bandCount: v.bandCount, crs: knownCrs(v.crs),
      resolution: v.resolution ?? null, noData: v.noData ?? null,
      ...(v.verticalDatum && { verticalDatum: v.verticalDatum }),
      range: { value: v.range ?? null, scope: v.range ? 'sampled' : 'unknown', description: 'Finite first-band nearest-thumbnail sample only; never global statistics.' } } : null,
    missing: [...(v.layers.length ? ['fields', 'geometryType'] : []), ...(!v.bbox ? ['extent'] : []),
      ...((raster && !knownCrs(v.crs)) || v.layers.some(l => !knownCrs(l.crs)) ? ['crs'] : []), ...(raster ? ['rasterDataType', 'geoTransform', 'noDataMeaning'] : [])],
    producer: { plugin: 'gis-data-preview', version: null, backendVersion: null, method: 'preview', acquisition: 'direct-host-service', sessionId, callId: v.source.callId, qc: v.source.qc },
    validation: null, scienceStatus: 'UNVERIFIED',
  }
}
/** @param raw - Direct schemaValidate return value, never caller JSON. @param path - Requested source.
 * @param layer - Exact requested layer. @param sessionId - Native Session. @param callId - Host correlation, not a persisted Tool receipt.
 * @returns Exact bounded validator facts; no extent is inferred. */
export function projectValidation(raw: unknown, path: string, layer: string, sessionId: string, callId: string): Projection {
  const p = validation.safeParse(raw)
  if (!p.success) throw new IndexError('INVALID_PRODUCER_RESULT')
  const v = p.data, r = v.schemaReport
  if (v.source.path !== path || v.source.layer !== layer || v.sessionId !== sessionId || v.callId !== callId
    || new Set(r.fields.map(f => f.name)).size !== r.fields.length) throw new IndexError('INVALID_PRODUCER_RESULT')
  return { path, sourceHash: v.source.sha256, format: 'GPKG',
    layers: [{ name: layer, crs: r.crs || null, featureCount: { value: r.checkedFeatures, scope: 'exact' }, fields: r.fields, geometryType: r.geometryType || null }],
    extent: { value: null, scope: 'unknown' }, raster: null, missing: ['extent', ...(!r.crs ? ['crs'] : [])],
    producer: { plugin: 'gis-schema-clean', version: v.pluginVersion, backendVersion: v.engine.gdal, method: 'schemaValidate', acquisition: 'direct-host-service', sessionId, callId, qc: null },
    validation: { validationStatus: v.validationStatus, fieldFindings: r.fieldFindings.length,
      geometryFindings: r.geometryFindings.length, failedRules: r.ruleCounts.filter(c => c.failed > 0).length,
      kinds: [...new Set([...r.fieldFindings, ...r.geometryFindings].map(f => f.kind))].sort() },
    scienceStatus: 'UNVERIFIED',
  }
}

/** @param raw - Scientific worker response. @param source - Rechecked discovery evidence.
 * @param sessionId - Authorized native Session. @returns Bounded header facts with explicit unknown coordinates. */
export function projectScientific(raw: unknown, source: ScientificDiscovery, sessionId: string): Projection {
  const base = {
    path: source.path, sourceHash: null, discoveryVersion: source.version, format: source.format,
    raster: null, validation: null, scienceStatus: 'UNVERIFIED',
    producer: { plugin: 'gis-metadata-index', version: null, backendVersion: null, method: 'refreshScientific',
      acquisition: 'direct-host-service' as const, sessionId, callId: null, qc: null },
  }
  if (source.format === 'geoparquet') {
    const report = z.union([z.strictObject({ value: geoparquet }), z.strictObject({ code: z.string().max(64) })]).safeParse(raw)
    if (!report.success) throw new IndexError('INVALID_PRODUCER_RESULT')
    if ('code' in report.data) throw new IndexError(report.data.code === 'SCIENTIFIC_LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : 'PRODUCER_UNAVAILABLE')
    const { name, crs, extent, featureCount, geometryType, fields } = report.data.value
    return { ...base, layers: [{ name, crs, fields, geometryType, featureCount: { value: featureCount, scope: 'exact' } }],
      extent: { value: extent, scope: extent ? 'reported' : 'unknown' },
      missing: [...(!extent ? ['extent'] : []), ...(!crs ? ['crs'] : []), ...(!geometryType ? ['geometryType'] : [])] }
  }
  const report = z.union([z.strictObject({ value: scientific }), z.strictObject({ code: z.string().max(64) })]).safeParse(raw)
  if (!report.success) throw new IndexError('INVALID_PRODUCER_RESULT')
  if ('code' in report.data) throw new IndexError(report.data.code === 'SCIENTIFIC_LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : 'PRODUCER_UNAVAILABLE')
  const value = report.data.value
  const expectedStorage = source.format === 'netcdf' ? ['netcdf4', 'cdf-1', 'cdf-2', 'cdf-5']
    : source.format === 'hdf5' ? ['hdf5'] : ['zarr-v2', 'zarr-v3']
  if (!expectedStorage.includes(value.storage) || new Set(value.variables.map(v => v.name)).size !== value.variables.length) {
    throw new IndexError('INVALID_PRODUCER_RESULT')
  }
  const bounds = value.variables.flatMap((v) => {
    const x = v.axes.X?.extent, y = v.axes.Y?.extent
    return v.crs && Array.isArray(x) && Array.isArray(y) ? [{ crs: v.crs, box: [x[0], y[0], x[1], y[1]] }] : []
  })
  const first = bounds[0]
  const extent = first && bounds.every(item => item.crs === first.crs && item.box.every((n, i) => n === first.box[i]))
    ? first.box : null
  return {
    ...base, scientific: value, layers: [], extent: { value: extent, scope: extent ? 'reported' : 'unknown' },
    missing: [...(!extent ? ['extent'] : []), ...(!value.variables.some(v => v.crs) ? ['crs'] : [])],
  }
}

/** @param previous - Hidden prior observations, usable only for identical bytes.
 * @param next - Newly checked producer observation. @returns At most nine deduplicated observations and eight layers. */
export function combine(previous: Metadata | undefined, next: Projection): Metadata {
  if (next.discoveryVersion !== undefined) {
    const { producer: _producer, validation: _validation, ...facts } = next
    return { ...facts, projections: [next] }
  }
  const key = (p: Projection) => JSON.stringify([p.producer.method,
    p.producer.method === 'preview' ? null : p.layers.map(l => l.name)])
  const retained = previous?.sourceHash === next.sourceHash ? previous.projections.filter(p => key(p) !== key(next)) : []
  const projections = [...retained, next].sort((a, b) => a.producer.method.localeCompare(b.producer.method)
    || key(a).localeCompare(key(b)))
  if (projections.length > 9) throw new IndexError('LIMIT_EXCEEDED')
  const layers = new Map<string, Projection['layers'][number]>()
  let extent: Projection['extent'] = { value: null, scope: 'unknown' }, raster: Projection['raster'] = null
  for (const p of projections) {
    if (p.path !== next.path || p.format !== next.format || p.sourceHash !== next.sourceHash
      || p.producer.sessionId !== next.producer.sessionId) throw new IndexError('INVALID_PRODUCER_RESULT')
    if (p.extent.value) extent = p.extent
    if (p.raster) raster = p.raster
    for (const l of p.layers) {
      const old = layers.get(l.name)
      if (old?.featureCount.value !== null && old?.featureCount.value !== undefined && l.featureCount.value !== null
        && old.featureCount.value !== l.featureCount.value) throw new IndexError('INVALID_PRODUCER_RESULT')
      layers.set(l.name, { ...l, crs: l.crs ?? old?.crs ?? null, fields: l.fields ?? old?.fields ?? null,
        geometryType: l.geometryType ?? old?.geometryType ?? null,
        featureCount: l.featureCount.value === null && old ? old.featureCount : l.featureCount })
    }
  }
  if (layers.size > 8) throw new IndexError('LIMIT_EXCEEDED')
  const values = [...layers.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { path: next.path, sourceHash: next.sourceHash, format: next.format, layers: values, extent, raster, projections,
    missing: [...(!extent.value ? ['extent'] : []), ...(values.some(l => l.fields === null) ? ['fields'] : []),
      ...(values.some(l => !l.geometryType) ? ['geometryType'] : []),
      ...(values.some(l => !l.crs) || raster && !raster.crs ? ['crs'] : []),
      ...(raster ? ['rasterDataType', 'geoTransform', 'noDataMeaning'] : [])], scienceStatus: 'UNVERIFIED' }
}
