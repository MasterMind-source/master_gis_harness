/** Whitelisted metadata projections; producer images, attributes and diagnostics are never indexed. */
import { z } from 'zod'
import { IndexError } from './source.ts'
const text = z.string().max(16384)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const bbox = z.array(z.number().finite()).length(4)
const pair = z.array(z.number().finite()).length(2)
const field = z.object({ name: z.string().min(1).max(128), type: z.string().min(1).max(64), nullable: z.boolean() }).strict()
const knownCrs = (value: string | null | undefined): string | null => !value || value.toLowerCase() === 'unknown' ? null : value
const preview = z.object({
  path: z.string().max(4096), sha256: hash, format: z.enum(['GeoTIFF', 'GPKG', 'PNG', 'JPEG']),
  layers: z.array(z.object({ name: z.string().min(1).max(1024), crs: text, featureCount: count.nullable() })).max(8),
  bbox: bbox.optional(), dimensions: z.array(count).length(2).optional(), bandCount: count.optional(),
  crs: text.nullable().optional(), range: pair.nullable().optional(), resolution: pair.nullable().optional(),
  noData: z.union([z.number().finite(), z.enum(['nan', 'inf', '-inf'])]).nullable().optional(),
  scienceStatus: z.string().max(128).optional(),
  source: z.object({ sessionId: z.string().max(256), callId: z.string().max(256).nullable(), qc: z.string().max(8192).nullable() }),
})
const validation = z.object({
  success: z.literal(true), tool: z.literal('dataset.schema_validate'),
  source: z.object({ path: z.string().max(512), layer: z.string().max(128), sha256: hash }),
  sessionId: z.string().max(256), callId: z.string().max(256), pluginVersion: z.string().max(64),
  schemaReport: z.object({
    checkedFeatures: count.max(2000), fields: z.array(field).max(128), crs: text, geometryType: z.string().max(128),
  }),
  validationStatus: z.enum(['passed', 'failed']), engine: z.object({ gdal: z.string().max(64) }),
})
/** Lossless JSON metadata; null facts always have explicit coverage in missing. */
export interface Metadata {
  path: string
  sourceHash: string
  format: string
  layers: { name: string; crs: string | null; featureCount: { value: number | null; scope: 'exact' | 'unknown' }; fields: z.infer<typeof field>[] | null; geometryType: string | null }[]
  extent: { value: number[] | null; scope: 'reported' | 'unknown' }
  raster: { dimensions: number[]; bandCount: number; crs: string | null; resolution: number[] | null; noData: number | string | null; range: { value: number[] | null; scope: 'sampled' | 'unknown'; description: string } } | null
  missing: string[]
  producer: { plugin: string; version: string | null; backendVersion: string | null; method: string; acquisition: 'direct-host-service'; sessionId: string; callId: string | null; qc: string | null }
  scienceStatus: string
}
/** @param raw - Return value from a trusted preview service invocation. @param path - Requested relative file.
 * @param sessionId - Authorized native Session. @returns Bounded facts without an asserted native receipt. */
export function projectPreview(raw: unknown, path: string, sessionId: string): Metadata {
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
      range: { value: v.range ?? null, scope: v.range ? 'sampled' : 'unknown', description: 'Finite first-band nearest-thumbnail sample only; never global statistics.' } } : null,
    missing: [...(v.layers.length ? ['fields', 'geometryType'] : []), ...(!v.bbox ? ['extent'] : []),
      ...((raster && !knownCrs(v.crs)) || v.layers.some(l => !knownCrs(l.crs)) ? ['crs'] : []), ...(raster ? ['rasterDataType', 'geoTransform', 'noDataMeaning'] : [])],
    producer: { plugin: 'gis-data-preview', version: null, backendVersion: null, method: 'preview', acquisition: 'direct-host-service', sessionId, callId: v.source.callId, qc: v.source.qc },
    scienceStatus: v.scienceStatus ?? 'UNVERIFIED',
  }
}
/** @param raw - Direct schemaValidate return value, never caller JSON. @param path - Requested source.
 * @param layer - Exact requested layer. @param sessionId - Native Session. @param callId - Host correlation, not a persisted Tool receipt.
 * @returns Exact bounded validator facts; no extent is inferred. */
export function projectValidation(raw: unknown, path: string, layer: string, sessionId: string, callId: string): Metadata {
  const p = validation.safeParse(raw)
  if (!p.success) throw new IndexError('INVALID_PRODUCER_RESULT')
  const v = p.data, r = v.schemaReport
  if (v.source.path !== path || v.source.layer !== layer || v.sessionId !== sessionId || v.callId !== callId
    || new Set(r.fields.map(f => f.name)).size !== r.fields.length) throw new IndexError('INVALID_PRODUCER_RESULT')
  return { path, sourceHash: v.source.sha256, format: 'GPKG',
    layers: [{ name: layer, crs: r.crs || null, featureCount: { value: r.checkedFeatures, scope: 'exact' }, fields: r.fields, geometryType: r.geometryType || null }],
    extent: { value: null, scope: 'unknown' }, raster: null, missing: ['extent', ...(!r.crs ? ['crs'] : [])],
    producer: { plugin: 'gis-schema-clean', version: v.pluginVersion, backendVersion: v.engine.gdal, method: 'schemaValidate', acquisition: 'direct-host-service', sessionId, callId, qc: null },
    scienceStatus: 'UNVERIFIED',
  }
}
