/** Reconstruct a bounded preview from the same authorized files that supplied the display. */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { datasetFid, maxSelectionFeatures, qgisIntent, selectionPolicySchema } from './click-back.ts'
import { datasetRevision } from './progressive.ts'
import { withPreviewFile } from './preview.ts'
import { selectionFailure } from './selection-errors.ts'
import type {
  DatasetFeatureRecord, DatasetPreview, DatasetPreviewRequest, DatasetPreviewResult, PreviewWindow, QgisSelectionIdentity,
  SelectionDetailReference, SelectionFailure, ViewerDeliveryResult,
} from './types.ts'

const path = z.string().min(1).max(1024).refine(value => !isAbsolute(value) && !value.split(/[\\/]/u).includes('..'))
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const raster = z.strictObject({
  path, sha256, bands: z.array(z.int().min(1).max(256)).min(1).max(3),
  window: z.strictObject({ west: z.number(), east: z.number(), north: z.number(), south: z.number() }).nullable(),
  stretch: z.strictObject({ mode: z.enum(['minmax', 'percentile', 'histogram']),
    low: z.number().min(0).max(100).optional(), high: z.number().min(0).max(100).optional() }),
  noDataMask: z.enum(['transparent', 'highlight']),
})
const schema = z.discriminatedUnion('kind', [
  qgisIntent,
  z.strictObject({ kind: z.literal('vector'), path, sha256, layer: z.int().min(0).max(63),
    fids: z.array(datasetFid).min(1).max(maxSelectionFeatures), revision: sha256.optional(),
    detail: z.strictObject({ version: sha256, offset: z.int().min(0).max(maxSelectionFeatures - 1) }).optional(),
  }),
  z.strictObject({ kind: z.literal('raster'), left: raster, right: raster.optional(),
    mode: z.enum(['single', 'swipe', 'side-by-side']), position: z.number().min(0).max(100) }),
  z.strictObject({ kind: z.literal('pick'), path, sha256, objectId: z.string().min(1).max(256),
    pickXyz: z.array(z.number()).length(3) }),
])

interface Scope {
  sessionId: string
  workspaceRoot: string
  deployment: string
  selectionPolicy?: z.input<typeof selectionPolicySchema>
  fits?(snapshot: string): boolean
  onDetail?(reference: SelectionDetailReference): void
  live(): boolean
  qgis?(selection: QgisSelectionIdentity): Promise<{ path: string; sha256: string }>
  inspect(path: string, request: DatasetPreviewRequest): Promise<DatasetPreviewResult>
  viewer(path: string, sha: string): Promise<ViewerDeliveryResult>
}

function denied(code: SelectionFailure): never {
  throw Object.assign(new Error(code), { code })
}

function combinedBounds(features: DatasetFeatureRecord[]): PreviewWindow | null {
  let bounds: PreviewWindow | null = null
  for (const feature of features) {
    const next = feature.bounds
    if (!next) continue
    bounds = bounds ? {
      west: Math.min(bounds.west, next.west), south: Math.min(bounds.south, next.south),
      east: Math.max(bounds.east, next.east), north: Math.max(bounds.north, next.north),
    } : next
  }
  return bounds
}

async function revision(scope: Scope, file: { path: string; sha256: string }) {
  return withPreviewFile(scope.deployment, scope.workspaceRoot, file.path, 256 * 1024 * 1024,
    async (fd, bytes, full) => {
      const info = await fd.stat({ bigint: true })
      if (info.nlink !== 1n) denied('SESSION_DENIED')
      const hash = createHash('sha256')
      let size = 0
      for await (const block of fd.createReadStream({ autoClose: false, end: bytes - 1 })) {
        if (!Buffer.isBuffer(block)) denied('UNAVAILABLE')
        size += block.length
        hash.update(block)
      }
      const fileSha256 = hash.digest('hex')
      if (fileSha256 !== file.sha256 || size !== bytes) denied('STALE')
      const version = datasetRevision(full, info)
      return { path: file.path, fileSha256, version }
    })
}

/** Derive the preview facts and revalidate the grant, files and QGIS identity when reading the selection.
 * @param scope - Session accessors and authorized workspace roots.
 * @param input - Untrusted preview selection.
 * @returns A reader for the verified selection and its current workspace version.
 */
export async function selectionReader(scope: Scope, input: unknown): Promise<() => Promise<string>> {
  const parsed = schema.safeParse(input)
  if (!parsed.success) denied('INVALID_GEOMETRY')
  const serialize = (value: object, detailReference?: SelectionDetailReference) => {
    const snapshot = JSON.stringify(detailReference ? { ...value, detailReference } : value)
    if (Buffer.byteLength(snapshot) > 8192 || scope.fits?.(snapshot) === false) return
    if (detailReference) scope.onDetail?.(detailReference)
    return snapshot
  }
  const intent = parsed.data
  if (!scope.live()) denied('SESSION_DENIED')
  async function workspaceVersion(files: { path: string; sha256: string }[], rendered?: Map<string, string>) {
    const root = await lstat(scope.workspaceRoot, { bigint: true })
    const revisions = []
    for (const file of files) {
      const live = await revision(scope, file)
      if (rendered && rendered.get(file.path) !== live.version) denied('STALE')
      revisions.push(live)
    }
    if (!scope.live()) denied('SESSION_DENIED')
    return createHash('sha256').update(JSON.stringify([scope.workspaceRoot,
      String(root.dev), String(root.ino), String(root.ctimeNs), revisions])).digest('hex')
  }
  if (intent.kind === 'qgis') {
    const { kind, ...identity } = intent
    return async () => {
      if (!scope.live()) denied('SESSION_DENIED')
      if (!scope.qgis) denied('UNAVAILABLE')
      const project = await scope.qgis(identity)
      const version = await workspaceVersion([project])
      const current = await scope.qgis(identity)
      if (!scope.live()) denied('SESSION_DENIED')
      if (current.path !== project.path || current.sha256 !== project.sha256) denied('STALE')
      return serialize({ sessionId: scope.sessionId, kind, ...identity, path: project.path,
        fileSha256: project.sha256, workspaceVersion: version }) ?? denied('UNAVAILABLE')
    }
  }
  const files = intent.kind === 'raster' ? [intent.left, ...intent.right ? [intent.right] : []] : [intent]
  const rendered = new Map<string, string>()
  const metadata = async (file: { path: string; sha256: string }) => {
    const result = await scope.inspect(file.path, { kind: 'metadata' })
    if (!result.ok) denied(selectionFailure(result.code))
    if (result.value.kind !== 'metadata') denied('UNAVAILABLE')
    if (result.value.sha256 !== file.sha256) denied('STALE')
    rendered.set(file.path, result.value.revision)
    return result.value
  }
  if (intent.kind === 'vector') {
    const policy = selectionPolicySchema.parse(scope.selectionPolicy)
    const { path, layer, fids, detail } = intent
    if (new Set(fids).size !== fids.length || (detail && detail.offset >= fids.length)) denied('INVALID_GEOMETRY')
    const meta = await metadata(intent)
    if (intent.revision !== undefined && intent.revision !== meta.revision) denied('STALE')
    const layerMeta = meta.layers[layer]
    if (!layerMeta) denied('INVALID_GEOMETRY')
    const version = createHash('sha256').update(JSON.stringify(
      [scope.sessionId, path, meta.sha256, meta.revision, layer, fids],
    )).digest('hex')
    if (detail && detail.version !== version) denied('STALE')
    const lookup = async (ids: string[], attributeLimit: number) => {
      const result = await scope.inspect(path, {
        kind: 'vector-feature-batch', revision: meta.revision, layer, fids: ids, attributeLimit,
      })
      if (!result.ok) denied(selectionFailure(result.code))
      if (result.value.kind !== 'vector-feature-batch') denied('UNAVAILABLE')
      return result.value.features
    }
    const offset = detail?.offset ?? 0
    const summary = !detail && fids.length > policy.maxDetailFeatures
    const ids = summary ? fids : fids.slice(offset, offset + policy.maxDetailFeatures)
    const records = await lookup(ids, summary ? 0 : policy.maxDetailAttributes)
    const bbox = combinedBounds(records)
    const featureSet = summary ? [] : records.map(({ fid, attributes, bounds }) => ({ fid, attributes, bbox: bounds }))
    return async () => {
      const workspace = await workspaceVersion(files, rendered)
      const base = { sessionId: scope.sessionId, workspaceVersion: workspace, path, fileSha256: meta.sha256,
        kind: intent.kind, layer: layerMeta.name, crs: layerMeta.crs || 'unknown' }
      if (!summary && !detail) {
        const snapshot = serialize({ ...base, featureSet })
        if (snapshot) return snapshot
      }
      if (detail) {
        const page = (rows: typeof featureSet) => {
          const next = offset + rows.length
          return serialize({ ...base, featureCount: fids.length, offset, featureSet: rows },
            next < fids.length ? { version, offset: next } : undefined)
        }
        for (let count = featureSet.length; count > 0; count--) {
          const snapshot = page(featureSet.slice(0, count))
          if (snapshot) return snapshot
        }
        const first = featureSet[0]
        if (!first) denied('STALE')
        const attributes = Object.entries(first.attributes)
        for (let count = attributes.length - 1; count >= 0; count--) {
          const row = { ...first, attributes: Object.fromEntries(attributes.slice(0, count)),
            omittedAttributes: attributes.length - count }
          const snapshot = page([row])
          if (snapshot) return snapshot
        }
        denied('UNAVAILABLE')
      }
      const snapshot = serialize({ ...base, featureCount: fids.length, bbox }, { version, offset: 0 })
      if (!snapshot) denied('UNAVAILABLE')
      return snapshot
    }
  }
  const render = async (file: z.infer<typeof raster>, primary?: Extract<DatasetPreview, { kind: 'raster' }>) => {
    const meta = await metadata(file)
    if (!meta.raster) denied('INVALID_GEOMETRY')
    if (intent.kind === 'raster' && intent.right && (!meta.raster.comparable || !meta.raster.units)) denied('INVALID_GEOMETRY')
    const { bands, stretch, noDataMask } = file
    if (primary && !primary.bounds) denied('INVALID_GEOMETRY')
    const result = await scope.inspect(file.path, { kind: 'raster', revision: meta.revision, bands,
      stretch: { mode: stretch.mode, ...(stretch.low === undefined ? {} : { low: stretch.low }),
        ...(stretch.high === undefined ? {} : { high: stretch.high }) },
      noDataMask, ...(primary ? {
        window: primary.bounds, targetCrs: primary.crs,
        targetGrid: { width: primary.sampledWidth, height: primary.sampledHeight, validMask: primary.validMask },
      } : { window: file.window, maxWidth: 640, maxHeight: 420 }) })
    if (!result.ok) denied(selectionFailure(result.code))
    if (result.value.kind !== 'raster') denied('UNAVAILABLE')
    if (result.value.coverage !== 'valid') denied('INVALID_GEOMETRY')
    const { range, crs, bounds, sampledWidth, sampledHeight } = result.value
    const facts = { path: file.path, fileSha256: file.sha256, bands, sampledWidth, sampledHeight, cmap: bands.length === 3 ? 'rgb' : 'gray',
      stretch, min: range?.[0] ?? null, max: range?.[1] ?? null, noDataMask, bbox: bounds, crs: crs || 'unknown' }
    return { view: result.value, facts }
  }
  const describe = async () => {
    if (intent.kind === 'raster') {
      if ((intent.mode === 'single') !== !intent.right) denied('INVALID_GEOMETRY')
      if (intent.right && intent.right.noDataMask !== intent.left.noDataMask) denied('INVALID_GEOMETRY')
      const { view, facts: left } = await render(intent.left)
      const right = intent.right ? (await render(intent.right, view)).facts : undefined
      return { kind: intent.kind, crs: left.crs, rasterParams: { left, right, mode: intent.mode, position: intent.position } }
    }
    const viewer = await scope.viewer(intent.path, intent.sha256)
    if (!viewer.ok) denied(selectionFailure(viewer.code))
    if (viewer.sha256 !== intent.sha256) denied('STALE')
    const raw = /<script id="viewer-data" type="application\/json">([^<]+)<\/script>/u.exec(viewer.html)?.[1]
    if (!raw) denied('UNAVAILABLE')
    const data = z.object({
      sessionId: z.literal(scope.sessionId), objectId: z.literal(intent.objectId), frame: z.object({ id: z.string() }),
    }).safeParse(JSON.parse(raw))
    if (!data.success) denied('STALE')
    return { kind: intent.kind, objectId: data.data.objectId, pickXyz: intent.pickXyz, crs: data.data.frame.id, units: 'm' }
  }
  const facts = await describe()
  return async () => {
    if (!scope.live()) denied('SESSION_DENIED')
    if (intent.kind === 'pick') {
      const viewer = await scope.viewer(intent.path, intent.sha256)
      if (!viewer.ok) denied(selectionFailure(viewer.code))
    }
    const version = await workspaceVersion(files, intent.kind === 'pick' ? undefined : rendered)
    return serialize({ sessionId: scope.sessionId, workspaceVersion: version, path: files[0]?.path,
      fileSha256: files[0]?.sha256, ...facts }) ?? denied('UNAVAILABLE')
  }
}
