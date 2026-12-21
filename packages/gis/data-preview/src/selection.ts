/** Reconstruct a bounded preview from the same authorized files that supplied the display. */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { qgisIntent } from './click-back.ts'
import { datasetRevision } from './progressive.ts'
import { withPreviewFile } from './preview.ts'
import { selectionFailure } from './selection-errors.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult, QgisSelectionIdentity, SelectionFailure, ViewerDeliveryResult } from './types.ts'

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
    fids: z.array(z.string().regex(/^-?[0-9]{1,19}$/u)).min(1).max(8) }),
  z.strictObject({ kind: z.literal('raster'), left: raster, right: raster.optional(),
    mode: z.enum(['single', 'swipe', 'side-by-side']), position: z.number().min(0).max(100) }),
  z.strictObject({ kind: z.literal('pick'), path, sha256, objectId: z.string().min(1).max(256),
    pickXyz: z.array(z.number()).length(3) }),
])

interface Scope {
  sessionId: string
  workspaceRoot: string
  deployment: string
  live(): boolean
  qgis?(selection: QgisSelectionIdentity): Promise<{ path: string; sha256: string }>
  inspect(path: string, request: DatasetPreviewRequest): Promise<DatasetPreviewResult>
  viewer(path: string, sha: string): Promise<ViewerDeliveryResult>
}

function denied(code: SelectionFailure): never {
  throw Object.assign(new Error(code), { code })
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
      return JSON.stringify({ sessionId: scope.sessionId, kind, ...identity, path: project.path,
        fileSha256: project.sha256, workspaceVersion: version })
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
  const render = async (file: z.infer<typeof raster>, targetCrs?: string) => {
    const meta = await metadata(file)
    if (!meta.raster) denied('INVALID_GEOMETRY')
    const { bands, stretch, noDataMask, window } = file
    const result = await scope.inspect(file.path, { kind: 'raster', revision: meta.revision, bands,
      stretch: { mode: stretch.mode, ...(stretch.low === undefined ? {} : { low: stretch.low }),
        ...(stretch.high === undefined ? {} : { high: stretch.high }) },
      noDataMask, window, maxWidth: 640, maxHeight: 420, ...(targetCrs ? { targetCrs } : {}) })
    if (!result.ok) denied(selectionFailure(result.code))
    if (result.value.kind !== 'raster') denied('UNAVAILABLE')
    const { range, crs, bounds } = result.value
    return { path: file.path, fileSha256: file.sha256, bands, cmap: bands.length === 3 ? 'rgb' : 'gray',
      stretch, min: range?.[0] ?? null, max: range?.[1] ?? null, noDataMask, bbox: bounds, crs: crs || 'unknown' }
  }
  const describe = async () => {
    if (intent.kind === 'vector') {
      const meta = await metadata(intent)
      const layer = meta.layers[intent.layer]
      if (!layer || new Set(intent.fids).size !== intent.fids.length) denied('INVALID_GEOMETRY')
      const featureSet = []
      for (const fid of intent.fids) {
        const result = await scope.inspect(intent.path, { kind: 'vector-feature', revision: meta.revision, layer: intent.layer, fid })
        if (!result.ok) denied(selectionFailure(result.code))
        if (result.value.kind !== 'vector-feature') denied('UNAVAILABLE')
        if (result.value.feature?.id !== fid) denied('STALE')
        featureSet.push({ fid, attributes: Object.fromEntries(Object.entries(result.value.feature.properties).slice(0, 6)),
          bbox: result.value.bounds })
      }
      return { kind: intent.kind, layer: layer.name, crs: layer.crs || 'unknown', featureSet }
    }
    if (intent.kind === 'raster') {
      if ((intent.mode === 'single') !== !intent.right) denied('INVALID_GEOMETRY')
      const left = await render(intent.left)
      const right = intent.right ? await render(intent.right, left.crs) : undefined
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
    return JSON.stringify({ sessionId: scope.sessionId, workspaceVersion: version, path: files[0]?.path,
      fileSha256: files[0]?.sha256, ...facts })
  }
}
