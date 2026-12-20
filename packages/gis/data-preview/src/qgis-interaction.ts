/** Layer commands and results carried between the sidebar and the Mode B worker. */
import type { QgisFrame, QgisSelectionIdentity } from './types.ts'

/** Named ramps offered by the Studio renderer. */
export const qgisRamps = ['viridis', 'magma', 'plasma', 'spectral', 'blues', 'reds', 'greens', 'rdylgn', 'terrain'] as const

/** Classification methods admitted by Studio. */
export const qgisMethods = ['equal_interval', 'quantile', 'jenks', 'pretty'] as const

/** An extent in project coordinates, ordered west, south, east, north. */
export type QgisExtent = [number, number, number, number]

/** Features use the same signed int64 representation as Studio click-back. */
export type QgisFid = QgisSelectionIdentity['fid']

/** The revision and render sequence that the sidebar is acting on. */
export type QgisFrameKey = Pick<QgisFrame, 'projectRevision' | 'requestSeq'>

/** Layer metadata for editing and querying the active project. */
export interface QgisLayer {
  layerId: string
  name: string
  kind: 'vector' | 'raster'
  visible: boolean
}

type ClassificationSource = {
  field?: string
  band?: number
}

/** Renderer settings accepted by Studio. */
export type QgisClassification =
  | { kind: 'single'; band?: number }
  | ({ kind: 'categorized' } & ClassificationSource)
  | ({
    kind: 'graduated'
    method: typeof qgisMethods[number]
    classes: number
  } & ClassificationSource)

/** Style edit with opacity expressed as a fraction. */
export interface QgisStyleEdit {
  action: 'set_layer_style'
  layerId: string
  colorRamp?: typeof qgisRamps[number]
  classification?: QgisClassification
  opacity?: number
}

/** Set a subset expression, or clear it with null. */
export interface QgisFilterEdit {
  action: 'set_layer_filter'
  layerId: string
  expression: string | null
}

/** Sort attributes by one source field. */
export interface QgisAttributeOrder {
  field: string
  direction: 'asc' | 'desc'
}

/** Page parameters for the active vector layer. */
export interface QgisAttributeQuery {
  action: 'query_attributes'
  layerId: string
  offset: number
  limit: number
  orderBy?: QgisAttributeOrder
  selectedOnly: boolean
}

/** Spatial selection in the rendered project's coordinates. */
export type QgisSpatialTarget =
  | { point: { x: number; y: number; tolerance: number } }
  | { bbox: QgisExtent }

/** Clear selection, or combine the current selection with one selector. */
export type QgisSelect = { action: 'select_features'; layerId: string } & (
  | { mode: 'clear' }
  | ({ mode: 'replace' | 'add' | 'toggle' } & (QgisSpatialTarget | { fids: QgisFid[] }))
)

/** The layer operations the sidebar may forward to Studio. */
export type QgisInteraction = QgisStyleEdit | QgisFilterEdit | QgisAttributeQuery | QgisSelect

/** Authoritative attributes and selection at the returned revision. */
export interface QgisAttributePage {
  action: 'query_attributes'
  layerId: string
  columns: { name: string; type: string }[]
  rows: { fid: QgisFid; values: (string | number | boolean | null)[] }[]
  totalCount: number
  filteredCount: number
  selectedFids: QgisFid[]
}

type InteractionValue =
  | { action: 'set_layer_style'; layerId: string; opacity: number }
  | (QgisFilterEdit & { matchedCount: number })
  | QgisAttributePage
  | {
    action: 'select_features'
    layerId: string
    selectedFids: QgisFid[]
    selectedCount: number
    selectedExtent: QgisExtent | null
  }

/** Worker result paired with the revision it read or produced. */
export type QgisInteractionValue = InteractionValue & { projectRevision: number }

/** Localized failure categories. A stale or unavailable project needs a fresh frame. */
export type QgisInteractionError = 'INVALID_INPUT' | 'INVALID_EXPRESSION' | 'STALE' | 'DRAFT_PENDING' | 'UNAVAILABLE'

/** Mutations include a redrawn frame, or null if the edit succeeded and redraw failed. Queries omit the frame. */
export type QgisInteractionResult =
  | { ok: true; result: QgisInteractionValue; frame?: QgisFrame | null }
  | { ok: false; code: QgisInteractionError }
