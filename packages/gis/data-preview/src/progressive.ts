import { basename, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { datasetFid, maxSelectionDetailAttributes, maxSelectionDetailFeatures, maxSelectionFeatures } from './click-back.ts'
import { SnapshotCache } from './snapshots.ts'
import { vectorPreviewBudget, type DatasetLayer, type PreviewSource } from './types.ts'
import { z } from 'zod'
import { withPreviewFile } from './preview.ts'
import type { PreviewRunner } from './runner.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult } from './types.ts'

const formats = new Map<string, readonly [string, number]>([['.gpkg', ['GPKG', 256]], ['.geojson', ['GeoJSON', 32]],
  ['.fgb', ['FlatGeobuf', 256]], ['.tif', ['GTiff', 256]], ['.tiff', ['GTiff', 256]]])
const window = z.object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() })
  .refine(box => box.west <= box.east && box.south <= box.north)
const revision = z.string().regex(/^[0-9a-f]{64}$/)
const requestId = z.string().max(128).optional()
const targetCrs = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,15}:[0-9]{1,9}$/).optional()
const vector = { revision, layer: z.number().int().min(0).max(63), requestId }
const band = z.number().int().min(1).max(256)
const offset = z.number().int().min(0).max(20000)
const gridWidth = z.int().min(1).max(640)
const gridHeight = z.int().min(1).max(420)
const validMask = z.base64().max(640 * 420 / 8 * 4 / 3)
function fitsGrid(mask: string, width: number, height: number) {
  const bytes = Buffer.from(mask, 'base64')
  const padding = bytes.length * 8 - width * height
  return padding >= 0 && padding < 8 && ((bytes.at(-1) ?? 0) & ((1 << padding) - 1)) === 0
}
const targetGrid = z.strictObject({ width: gridWidth, height: gridHeight, validMask })
  .refine(grid => fitsGrid(grid.validMask, grid.width, grid.height))
const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata') }).strict(),
  z.object({ kind: z.literal('vector'), revision, layer: z.number().int().min(0).max(63),
    offset: z.number().int().min(0).max(20000), window: window.nullable() }).strict(),
  z.object({ kind: z.literal('vector-viewport'), ...vector, window: window.nullable(), targetCrs }).strict(),
  z.object({ kind: z.literal('vector-feature'), ...vector, fid: z.union([z.number().int(), z.string().regex(/^-?[0-9]{1,19}$/)]), targetCrs }).strict(),
  z.strictObject({ kind: z.literal('vector-feature-batch'), ...vector,
    fids: z.array(datasetFid).min(1).max(maxSelectionFeatures),
    attributeLimit: z.int().min(0).max(maxSelectionDetailAttributes),
  }).refine(({ fids, attributeLimit }) => new Set(fids).size === fids.length
    && (!attributeLimit || fids.length <= maxSelectionDetailFeatures)),
  z.object({ kind: z.literal('vector-attributes'), ...vector, offset, limit: z.number().int().min(1).max(25).optional() }).strict(),
  z.object({ kind: z.literal('raster'), revision, band: band.optional(), requestId, window: window.nullish(),
    targetCrs: targetCrs.nullable(), targetGrid: targetGrid.optional(),
    maxWidth: gridWidth.optional(), maxHeight: gridHeight.optional(),
    bands: z.array(band).refine(values => values.length === 1 || values.length === 3).optional(),
    stretch: z.object({ mode: z.enum(['minmax', 'percentile', 'histogram']), low: z.number().min(0).max(100).optional(),
      high: z.number().min(0).max(100).optional() }).strict().refine(item => (item.low ?? 2) < (item.high ?? 98)).optional(),
    noDataMask: z.enum(['transparent', 'highlight']).optional() }).strict()
    .refine(view => !view.targetGrid || (view.targetCrs && view.window
      && view.window.east > view.window.west && view.window.north > view.window.south
      && view.targetGrid.width <= (view.maxWidth ?? 640) && view.targetGrid.height <= (view.maxHeight ?? 420))),
])
const primitive = z.union([z.string().max(256), z.number(), z.boolean(), z.null()])
const crs = z.string().max(256)
const spatial = {
  crs, crsKnown: z.boolean(), comparable: z.boolean(),
  units: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('geographic') }),
    z.object({ kind: z.literal('projected'), linearUnit: z.string().min(1).max(256), metersPerUnit: z.number().positive() }),
  ]).nullable(),
}
function validSpatial(item: Pick<DatasetLayer, 'crs' | 'crsKnown' | 'comparable' | 'units'>) {
  return !item.comparable || (item.crsKnown && item.units && targetCrs.safeParse(item.crs).success)
}
const layer = z.object({ name: z.string().max(256), ...spatial, geometry: z.string().max(80),
  featureCount: z.number().int().nonnegative().nullable(), indexed: z.boolean(), bounds: window.nullable() }).refine(validSpatial)
const field = z.object({ name: z.string().max(256), type: z.string().max(64) })
const feature = z.object({ id: z.string().max(64), properties: z.record(z.string().max(256), primitive),
  shapes: z.array(z.object({ kind: z.enum(['point','line','polygon']),
    paths: z.array(z.array(z.array(z.number()).length(2)).max(512)).max(64) })).max(64) })
const row = z.object({ id: z.string().max(64), values: z.array(primitive).max(24) })
const noData = z.string().max(64).nullable()
const dataType = z.string().max(64)
const histogram = z.array(z.int().nonnegative()).length(32)
const bandStats = z.object({
  band, counts: histogram, noData,
  range: z.tuple([z.number(), z.number()]).refine(([low, high]) => low <= high).nullable(),
  validPixels: z.int().nonnegative(),
}).refine(stats => (stats.range !== null) === (stats.validPixels > 0)
  && stats.counts.reduce((sum, count) => sum + count, 0) === stats.validPixels)
const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata'), format: z.string(), totalLayers: z.number().int().nonnegative(),
    layers: z.array(layer).max(64), raster: z.object({ width: z.number().int().positive(),
      height: z.number().int().positive(), bands: z.number().int().positive(),
      bounds: window.nullable().default(null), ...spatial, noData, dataType,
      resolution: z.array(z.number()).length(2).nullable() }).refine(validSpatial).nullable() }),
  z.object({ kind: z.literal('vector'), layer: z.number().int(), offset: z.number().int(), more: z.boolean(),
    fields: z.array(field).max(24), totalFields: z.number().int(), bounds: window.nullable(),
    rows: z.array(z.object({ id: z.string().max(64), values: z.array(primitive).max(24) })).max(25),
    features: z.array(feature).max(vectorPreviewBudget.features), sampleLimited: z.boolean() }),
  z.object({ kind: z.literal('vector-attributes'), fields: z.array(field).max(24), totalFields: z.number().int(),
    rows: z.array(row).max(25), totalRows: z.number().int().nullable(), more: z.boolean(), requestId }),
  z.object({ kind: z.literal('vector-feature'), feature: feature.nullable(), bounds: window.nullable(), crs, requestId }),
  z.object({ kind: z.literal('vector-feature-batch'), features: z.array(z.object({
    fid: datasetFid, bounds: window.nullable(), attributes: z.record(z.string().max(256), primitive),
  })).max(maxSelectionFeatures), requestId }),
  z.object({ kind: z.literal('vector-viewport'), features: z.array(feature).max(vectorPreviewBudget.features), bounds: window.nullable(), crs,
    renderedFeatures: z.number().int(), vertices: z.int().min(0).max(vectorPreviewBudget.vertices),
    sampleLimited: z.boolean(), requestId }),
  z.object({ kind: z.literal('raster'), crs, bounds: window.nullable(), bands: z.array(band).min(1).max(3),
    bandStats: z.array(bandStats).max(3), histogram: z.array(histogram).max(3), requestId, band,
    image: z.string().max(1600000).startsWith('data:image/png;base64,'),
    sampledWidth: gridWidth, sampledHeight: gridHeight, validMask, coverage: z.enum(['valid', 'no-overlap', 'all-nodata']),
    dataType: z.string().max(64), noData: z.string().max(64).nullable(), range: z.array(z.number()).length(2).nullable(),
    overviews: z.number().int().nonnegative() })
    .refine(view => fitsGrid(view.validMask, view.sampledWidth, view.sampledHeight)
      && view.bandStats.length === view.bands.length
      && view.bandStats.every((stats, index) => stats.band === view.bands[index]
        && stats.validPixels <= view.sampledWidth * view.sampledHeight)
      && (view.coverage === 'valid') === Buffer.from(view.validMask, 'base64').some(byte => byte !== 0)),
])

/** File identity shared by rendered snapshots and live selection checks.
 * @param full - Resolved dataset path.
 * @param info - Metadata from the open file descriptor.
 * @returns Digest of the path and file revision.
 */
export function datasetRevision(full: string, info: import('node:fs').BigIntStats): string {
  return createHash('sha256').update(JSON.stringify([full, ...[
    info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs,
  ].map(String)])).digest('hex')
}

const defaults = new SnapshotCache()

/**
 * Read a bounded dataset snapshot under both workspace roots.
 * @returns Metadata or a bounded view over a private snapshot.
 * @param runner - Isolated dataset reader.
 * @param workspace - Root authorized by the deployment.
 * @param session - Authorized Session workspace.
 * @param path - Workspace file to preview.
 * @param request - Requested dataset operation and view bounds.
 * @param signal - Cancels the operation.
 * @param cache - Private snapshot cache.
 * @param resolveSource - Looks up recorded evidence for the file digest.
 */
export async function readDataset(runner: PreviewRunner, workspace: string, session: string, path: string,
  request: DatasetPreviewRequest, signal: AbortSignal, cache = defaults,
  resolveSource?: (path: string, sha256: string) => Promise<PreviewSource>): Promise<DatasetPreviewResult> {
  const suffix = extname(path).toLowerCase()
  const format = formats.get(suffix)
  if (!format) return { ok: false, code: 'FORMAT' }
  if (!requestSchema.safeParse(request).success) return { ok: false, code: 'VIEW_REQUEST' }
  let release: (() => void) | undefined
  try {
    const snapshot = await withPreviewFile(workspace, session, path, format[1] * 1024 * 1024, async (fd, bytes, full) => {
      signal.throwIfAborted()
      const info = await fd.stat({ bigint: true })
      const key = datasetRevision(full, info)
      if (request.kind !== 'metadata' && request.revision !== key) return null
      const lease = await cache.acquire(key, fd, bytes, suffix, signal)
      release = () => { lease.release() }
      return { ...lease, bytes, key, full }
    })
    if (!snapshot) return { ok: false, code: 'CHANGED' }
    const raw: unknown = JSON.parse(await runner.run([DATASET_RENDER, snapshot.copy, format[0], JSON.stringify(request)],
      { signal, timeoutMs: 12000, maxBytes: 2097152 }))
    const failure = z.object({ error: z.enum(['FORMAT', 'VIEW_REQUEST', 'RASTER_TYPE', 'NO_VALID_DATA', 'UNKNOWN_CRS', 'CRS_MISMATCH', 'LIMIT']) }).safeParse(raw)
    if (failure.success) return { ok: false, code: failure.data.error }
    const parsed = replySchema.parse(raw)
    if (request.kind === 'raster' && request.targetGrid) {
      const { width, height } = request.targetGrid
      const bounds = request.window
      const primaryMask = Buffer.from(request.targetGrid.validMask, 'base64')
      if (parsed.kind !== 'raster' || !bounds || !parsed.bounds || parsed.crs !== request.targetCrs
        || parsed.sampledWidth !== width || parsed.sampledHeight !== height
        || Buffer.from(parsed.validMask, 'base64').some((byte, index) => (byte & ~(primaryMask[index] ?? 0)) !== 0)
        || parsed.bounds.west !== bounds.west || parsed.bounds.east !== bounds.east
        || parsed.bounds.south !== bounds.south || parsed.bounds.north !== bounds.north) {
        return { ok: false, code: 'READ_FAILED' }
      }
    }
    if (request.kind === 'vector-feature-batch') {
      if (parsed.kind !== request.kind) return { ok: false, code: 'READ_FAILED' }
      if (parsed.features.length !== request.fids.length
        || parsed.features.some((item, i) => item.fid !== request.fids[i])) return { ok: false, code: 'STALE' }
      if (parsed.features.some(item => Object.keys(item.attributes).length > request.attributeLimit)) {
        return { ok: false, code: 'READ_FAILED' }
      }
    }
    if (parsed.kind === 'metadata' || parsed.kind === 'raster') {
      const source = await resolveSource?.(snapshot.full, snapshot.sha256)
        ?? { sessionId: '', callId: null, qc: null, recordedHash: null, verified: false }
      signal.throwIfAborted()
      const scienceStatus = source.verified ? 'VERIFIED' : 'UNKNOWN'
      if (parsed.kind === 'raster') return { ok: true, value: { ...parsed, scienceStatus } }
      return { ok: true, value: { ...parsed, schemaVersion: 2, bytes: snapshot.bytes, sha256: snapshot.sha256,
        name: basename(snapshot.full), revision: snapshot.key, scienceStatus, source } }
    }
    return { ok: true, value: parsed }
  } catch (error) {
    const code = signal.aborted ? 'CANCELLED' : (error as NodeJS.ErrnoException | null)?.code ?? 'READ_FAILED'
    return { ok: false, code: ({ ENOENT: 'NOT_FOUND', EACCES: 'PERMISSION', EPERM: 'PERMISSION' } as Record<string, string>)[code] ?? code }
  } finally { release?.() }
}

// Only explicit drivers, a local copy and schema-validated view coordinates reach GDAL.
const DATASET_RENDER = 'dataset'
