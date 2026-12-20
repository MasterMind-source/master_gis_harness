/** Mode B IPC values. Feature identifiers follow desktop v1, including signed decimal int64 strings. */
import { z } from 'zod'

const id = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u)
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const selector = z.string().min(1).max(305)
const version = z.string().regex(/^[a-z0-9][a-z0-9._+-]{0,47}$/u)

/** Accepted aliases for an approved registry document reference. */
export const assetReference = z.strictObject({
  assetId: selector.optional(),
  asset_id: selector.optional(),
  version: version.optional(),
  snapshotDigest: digest.optional(),
  snapshot_id: digest.optional(),
})
/** Identity of the verified snapshot and XML file bound to a QGIS object. */
export const assetMetadata = z.strictObject({
  asset_id: selector, snapshot_digest: digest, sha256: digest, version,
})
const revision = z.int().nonnegative()
const fid = z.union([z.int(), z.string().refine(value =>
  /^(?:0|-?[1-9][0-9]{0,18})$/u.test(value) && BigInt.asIntN(64, BigInt(value)) === BigInt(value))])
const extent = z.tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(([west, south, east, north]) => west < east && south < north)
const layerIds = z.array(id).max(1000).refine(ids => new Set(ids).size === ids.length)
const size = z.int().min(1).max(4096)
const mm = z.number().min(0.1).max(10000)
const label = z.string().max(512)
const styleFormat = z.enum(['qml', 'sld'])
const style = z.strictObject({ action: z.literal('style'), layerId: id })
const template = z.strictObject({ action: z.literal('template'), name: id })
const assetEdit = assetReference.shape

/** Wire schemas used by the owning Host and its cartography tools. */
export const wire = {
  view: z.strictObject({ width: size, height: size, extent }),
  pixel: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), layerId: id.optional() }),
  selection: z.strictObject({ revision, layerId: id, dataDigest: digest, fid, fids: z.array(fid).min(1).max(8).optional() }),
  frame: z.strictObject({ width: size, height: size, extent, png: z.base64().startsWith('iVBORw0KGgo') }),
  snapshot: z.strictObject({
    project: z.strictObject({ path: z.string(), revision, sha256: digest, dirty: z.boolean(), title: label, crs: label }),
    layers: z.array(z.strictObject({
      layerId: id, name: label, kind: z.enum(['vector', 'raster']), crs: label, visible: z.boolean(), dataDigest: digest,
      style_asset: assetMetadata.exactOptional(),
    })).max(1000),
    layouts: z.array(z.strictObject({
      layoutId: id, name: label, template_asset: assetMetadata.exactOptional(),
      pages: z.array(z.strictObject({ widthMm: mm, heightMm: mm })).max(100),
      frames: z.array(z.strictObject({ frameId: label, layerIds, extent, crs: label, widthMm: mm, heightMm: mm })).max(1000),
    })).max(1000),
  }),
  export: z.discriminatedUnion('format', [
    z.strictObject({ format: styleFormat, layerId: id }),
    z.strictObject({ format: z.literal('qpt'), layoutId: id }),
  ]),
  document: z.strictObject({
    format: z.enum(['qml', 'sld', 'qpt']),
    document: z.string().min(1).refine(value => Buffer.byteLength(value) <= 1048576),
  }),
  target: z.discriminatedUnion('action', [style, template]),
  edit: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('visibility'), layerId: id, visible: z.boolean() }),
    z.strictObject({ action: z.literal('order'), layerIds }),
    style.extend(assetEdit),
    template.extend({ ...assetEdit, replace: z.boolean().optional() }),
    z.strictObject({ action: z.literal('frame'), layoutId: id, frameId: label.min(1), layerIds, extent }),
  ]),
  layoutFrame: z.strictObject({
    width: size, height: size, png: z.base64().startsWith('iVBORw0KGgo'),
    layoutId: id, template_asset: assetMetadata.exactOptional(), style_assets: z.array(assetMetadata).exactOptional(),
  }),
  response: z.strictObject({
    projectRevision: revision, requestSeq: revision, value: z.unknown(),
    error: z.enum(['INVALID_INPUT', 'DATA_CHANGED', 'STALE', 'SYNC_FAILED', 'PROJECT_FAILED', 'INVALID_PROJECT']).optional(),
  }),
}

/** Identity of the displayed render, required for pixel picking. */
export interface FrameKey {
  projectRevision: number
  requestSeq: number
}

type StudioCode = NonNullable<z.infer<typeof wire.response>['error']> | 'CRASH' | 'CLOSED' | 'BUSY'
  | 'LOCK_CONFLICT' | 'LOCK_LOST' | 'MODE_CONFLICT' | 'DIRTY_PROJECT' | 'STALE_LEASE' | 'CAS_CONFLICT'
  | 'WRITE_UNKNOWN' | 'HANDOVER_FAILED' | 'MODE_A_UNAVAILABLE' | 'MODE_A_FAILED'
  | 'ASSET_REGISTRY_REQUIRED' | 'ASSET_NOT_FOUND' | 'ASSET_REFUSED'

const guidance: Partial<Record<StudioCode, string>> = {
  ASSET_REGISTRY_REQUIRED: 'Configure the approved GIS asset registry root.',
  ASSET_NOT_FOUND: 'Activate the asset or choose an asset and pin from committed registry history.',
  ASSET_REFUSED: 'Check the asset reference, approved digest and safe QGIS XML.',
  MODE_A_UNAVAILABLE: 'Check Mode A helper availability before starting a desktop stream.',
  MODE_A_FAILED: 'Check the desktop helpers and relative data sources. Abort the handover to resume preview.',
  LOCK_CONFLICT: 'Another Session holds this project. Wait until it closes.',
  LOCK_LOST: 'Project ownership cannot be verified. Stop editing and check the lock file.',
  MODE_CONFLICT: 'Wait for Mode B to resume before using the preview.',
  DIRTY_PROJECT: 'The preview has unsaved edits. Closing the project would discard them.',
  STALE_LEASE: 'Check the active project and generation before requesting a handover.',
  CAS_CONFLICT: 'The saved file changed or is unreadable. Stop editing and review the saved version.',
  INVALID_PROJECT: 'Check the QGIS archive and its data sources, or abort the handover.',
  WRITE_UNKNOWN: 'The saved version is uncertain. Stop editing and verify the file before reopening.',
}

/** Stable reasons to refresh a frame, reconcile a saved project or stop using the worker. */
export class StudioError extends Error {
  constructor(readonly code: StudioCode, options?: ErrorOptions) {
    super('QGIS Studio ' + code + '. ' + (guidance[code] ?? 'Reopen or inspect the project before retrying.'), options)
  }
}
