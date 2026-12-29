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
const coordinate = z.number().min(-1e12).max(1e12)
const interactionExtent = z.tuple([coordinate, coordinate, coordinate, coordinate]).refine(
  ([west, south, east, north]) => west < east && south < north,
)
const expression = z.string().trim().min(1).max(2048)
const field = z.string().min(1).max(256)
const opacity = z.number().min(0).max(1)
const band = z.int().min(1).max(1024)
const classification = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('single'), band: band.optional() }),
  z.strictObject({ kind: z.literal('categorized'), field: field.optional(), band: band.optional() }),
  z.strictObject({
    kind: z.literal('graduated'), field: field.optional(), band: band.optional(),
    method: z.enum(['equal_interval', 'quantile', 'jenks', 'pretty']), classes: z.int().min(2).max(12),
  }),
])
const colorRamp = z.union([
  z.enum(['viridis', 'magma', 'plasma', 'spectral', 'blues', 'reds', 'greens', 'rdylgn', 'terrain']),
  z.array(z.string().regex(/^#[0-9a-f]{6}$/iu)).min(2).max(16),
])
const selectedFids = z.array(fid).max(1000)
const layoutText = (max: number) => z.string().max(max)
  .refine(value => !value.includes('[%') && Array.from(value).every(ch => ch >= ' ' || ch === '\n' || ch === '\t'))
const itemId = z.uuid()
const positionMm = z.number().min(-10000).max(10000)
const layoutChanges = z.strictObject({
  xMm: positionMm.optional(), yMm: positionMm.optional(), widthMm: mm.optional(), heightMm: mm.optional(),
  rotation: z.number().min(-360).max(360).optional(), visible: z.boolean().optional(),
  text: layoutText(2048).optional(), fontSize: z.number().min(1).max(144).optional(),
  extent: interactionExtent.optional(), scale: z.number().min(1).max(1e9).optional(), title: layoutText(256).optional(),
}).refine(change => Object.values(change).some(value => value !== undefined)
  && (change.extent === undefined || change.scale === undefined))
const layoutItem = {
  itemId, name: label, type: z.int(), xMm: z.number(), yMm: z.number(),
  widthMm: z.number().nonnegative(), heightMm: z.number().nonnegative(), rotation: z.number(), visible: z.boolean(),
}
const rectangle = z.tuple([z.number(), z.number(), z.number(), z.number()])
const layoutItemState = z.discriminatedUnion('kind', [
  z.strictObject({ ...layoutItem, kind: z.literal('label'), text: z.string().max(2048), fontSize: z.number() }),
  z.strictObject({ ...layoutItem, kind: z.literal('map'), extent: rectangle, scale: z.number().nonnegative() }),
  z.strictObject({ ...layoutItem, kind: z.enum(['legend', 'scalebar']), title: z.string().max(256) }),
  z.strictObject({ ...layoutItem, kind: z.literal('other') }),
])

/** Relative file names accepted by Mode B, including plain QGIS projects. */
export const projectPathSchema = z.string().max(4096).refine(value =>
  /\.qg[zs]$/iu.test(value) && !/[\\:\0]/u.test(value)
  && !value.split('/').some(part => !part || part === '.' || part === '..' || part === '.gis-studio-drafts'))

/** Metadata for the last acknowledged persistent edit. */
export const draftIdentity = z.strictObject({
  projectDigest: digest,
  revision,
  lease: z.int().positive(),
})
/** A discard request identifies both the checkpoint and the live project shown to the caller. */
export const discardGuard = z.strictObject({ draft: draftIdentity, projectRevision: revision })
/** Optional revision and identity from a recovery prompt. */
export const draftGuard = draftIdentity.partial()

/** Draft state suitable for a recovery prompt. The QGIS payload stays on the Host. */
export type DraftRecovery =
  | { available: false }
  | (z.output<typeof draftIdentity> & {
    available: true
    stale: boolean
    updatedAt: string
    operationCount: number
    summary: string
  })

/** Wire schemas used by the owning Host and its cartography tools. */
export const wire = {
  checkpoint: z.strictObject({
    archive: z.base64().min(4).max(11184812),
    relativePaths: z.boolean(),
    styles: z.array(z.strictObject({ layerId: id, asset: assetMetadata })).max(1000),
    templates: z.array(z.strictObject({ name: label, asset: assetMetadata })).max(1000),
  }),
  staged: z.strictObject({ sha256: digest }),
  interaction: z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('set_layer_style'), layerId: id,
      opacity: opacity.optional(), colorRamp: colorRamp.optional(), classification: classification.optional(),
    }).refine(edit => edit.opacity !== undefined || edit.colorRamp !== undefined || edit.classification !== undefined),
    z.strictObject({ action: z.literal('set_layer_filter'), layerId: id, expression: expression.nullable() }),
    z.strictObject({
      action: z.literal('query_attributes'), layerId: id, offset: z.int().min(0).max(1000000).default(0),
      limit: z.int().min(1).max(200).default(50), filterExpression: expression.optional(), selectedOnly: z.boolean().optional(),
      orderBy: z.strictObject({ field, direction: z.enum(['asc', 'desc']) }).optional(),
    }),
    z.strictObject({
      action: z.literal('select_features'), layerId: id, mode: z.enum(['replace', 'add', 'toggle', 'clear']).default('replace'),
      fids: selectedFids.min(1).optional(), bbox: interactionExtent.optional(),
      point: z.strictObject({ x: coordinate, y: coordinate, tolerance: z.number().gt(0).max(1e9) }).optional(),
    }).refine(edit => [edit.fids, edit.bbox, edit.point].filter(value => value !== undefined).length
      === (edit.mode === 'clear' ? 0 : 1)),
    z.strictObject({ action: z.literal('inspect_layout'), layoutId: id }),
    z.strictObject({ action: z.literal('update_layout_item'), layoutId: id, itemId, changes: layoutChanges }),
  ]),
  interactionResult: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('set_layer_style'), layerId: id, opacity }),
    z.strictObject({ action: z.literal('set_layer_filter'), layerId: id, expression: expression.nullable(), matchedCount: revision }),
    z.strictObject({
      action: z.literal('query_attributes'), layerId: id, selectedFids,
      columns: z.array(z.strictObject({ name: z.string().max(256), type: z.string().max(128) })).max(256),
      rows: z.array(z.strictObject({
        fid, values: z.array(z.union([z.string().max(2048), z.number(), z.boolean(), z.null()])).max(256),
      })).max(200),
      totalCount: revision, filteredCount: revision,
    }),
    z.strictObject({
      action: z.literal('select_features'), layerId: id, selectedFids, selectedExtent: rectangle.nullable(), selectedCount: revision,
    }),
    z.strictObject({ action: z.literal('inspect_layout'), layoutId: id, items: z.array(layoutItemState).max(1000) }),
    z.strictObject({ action: z.literal('update_layout_item'), layoutId: id, item: layoutItemState }),
  ]),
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
    projectRevision: revision, requestSeq: revision, value: z.unknown(), checkpoint: z.unknown().optional(),
    projectDigest: digest.optional(),
    error: z.enum([
      'INVALID_INPUT', 'INVALID_EXPRESSION', 'DATA_CHANGED', 'STALE', 'SYNC_FAILED', 'PROJECT_FAILED', 'INVALID_PROJECT', 'SAVE_FAILED',
    ]).optional(),
  }),
}

/** Identity of the displayed render, required for pixel picking. */
export interface FrameKey {
  projectRevision: number
  requestSeq: number
}

type StudioCode = NonNullable<z.infer<typeof wire.response>['error']> | 'CRASH' | 'CLOSED' | 'BUSY'
  | 'UNTRUSTED_WORKSPACE' | 'QGIS_VIEWER_UNAVAILABLE'
  | 'LOCK_CONFLICT' | 'LOCK_LOST' | 'MODE_CONFLICT' | 'DIRTY_PROJECT' | 'STALE_LEASE' | 'CAS_CONFLICT'
  | 'WRITE_UNKNOWN' | 'HANDOVER_FAILED' | 'MODE_A_UNAVAILABLE' | 'MODE_A_FAILED'
  | 'ASSET_REGISTRY_REQUIRED' | 'ASSET_NOT_FOUND' | 'ASSET_REFUSED'
  | 'DRAFT_PENDING' | 'DRAFT_STALE' | 'DRAFT_FAILED'

/** A status read with no active project can be followed by an explicit open. */
export const closedProject = {
  mode: 'closed',
  code: 'NO_QGIS_PROJECT',
  guidance: 'Open the target .qgz or .qgs in this Session only if the task requires that project. '
    + 'Use file or format-specific tools for standalone data files.',
} as const

/** Mode A fallback guidance. Mode B still requires an approved project and PyQGIS. */
export const viewerUnavailable = {
  code: 'QGIS_VIEWER_UNAVAILABLE',
  fallbackMode: 'mode-b',
  guidance: 'Use Mode B with an approved .qgz or .qgs project and offscreen PyQGIS. '
    + 'If a Mode A handover is pending, abort it before resuming the preview.',
} as const

const guidance: Partial<Record<StudioCode, string>> = {
  INVALID_INPUT: 'Check the required fields for this action and correct the arguments. Use file or format-specific tools for standalone data files.',
  INVALID_EXPRESSION: 'Use layer field names, literal values and comparison or boolean operators.',
  CLOSED: closedProject.guidance,
  UNTRUSTED_WORKSPACE: 'Open this Session in the active instance workspace or ask the operator to approve the workspace.',
  DRAFT_PENDING: 'Recover or discard the saved draft before editing this project.',
  DRAFT_STALE: 'The draft belongs to a different saved version. Review the project or discard the draft.',
  DRAFT_FAILED: 'Check the project draft before resuming edits.',
  SAVE_FAILED: 'The project could not be staged. Check the workspace and retry saving.',
  ASSET_REGISTRY_REQUIRED: 'Configure the approved GIS asset registry root.',
  ASSET_NOT_FOUND: 'Activate the asset or choose an asset and pin from committed registry history.',
  ASSET_REFUSED: 'Check the asset reference, approved digest and safe QGIS XML.',
  MODE_A_UNAVAILABLE: viewerUnavailable.guidance,
  QGIS_VIEWER_UNAVAILABLE: viewerUnavailable.guidance,
  MODE_A_FAILED: 'Check the desktop helpers and relative data sources. Abort the handover to resume preview.',
  LOCK_CONFLICT: 'Another Session holds this project. Wait until it closes.',
  LOCK_LOST: 'Project ownership cannot be verified. Stop editing and check the lock file.',
  MODE_CONFLICT: 'Wait for Mode B to resume before using the preview.',
  DIRTY_PROJECT: 'Save or discard the unsaved preview edits before starting desktop editing.',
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
