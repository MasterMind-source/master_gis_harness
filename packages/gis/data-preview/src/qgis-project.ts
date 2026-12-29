/** Mode B project, recovery and print layout data exposed to the Session sidebar. */
import type { QgisExtent, QgisInteractionError, QgisLayer } from './qgis-interaction.ts'
import type { QgisFrame } from './types.ts'

/** Identity required for an operation on the currently open Studio project. */
export interface QgisProjectGuard {
  projectId: string
  leaseGeneration: number
  projectRevision: number
}

/** Identity and public metadata of a saved Studio draft. */
export interface QgisDraftIdentity {
  projectDigest: string
  revision: number
  lease: number
}

/** Studio's recovery decision for the active saved project. */
export type QgisDraftRecovery = { available: false } | (QgisDraftIdentity & {
  available: true
  stale: boolean
  updatedAt: string
  operationCount: number
  summary: string
})

/** Named print layout in the active project. */
export interface QgisLayout {
  layoutId: string
  name: string
}

/** Active project's public metadata. The draft checkpoint and local file paths stay on the Host. */
export interface QgisProject extends QgisProjectGuard {
  path: string
  title: string
  sha256: string
  dirty: boolean
  layers: QgisLayer[]
  layouts: QgisLayout[]
  draftRecovery: QgisDraftRecovery
}

/** Common properties on inspectable print layout items. */
interface LayoutGeometry {
  itemId: string
  name: string
  type: number
  xMm: number
  yMm: number
  widthMm: number
  heightMm: number
  rotation: number
  visible: boolean
}

/** Studio's editable items, discriminated by their type-specific properties. */
export type QgisLayoutItem = LayoutGeometry & (
  | { kind: 'label'; text: string; fontSize: number }
  | { kind: 'map'; extent: QgisExtent; scale: number }
  | { kind: 'legend' | 'scalebar'; title: string }
  | { kind: 'other' }
)

/** Changed layout properties only. A map item accepts either extent or scale in one update. */
export interface QgisLayoutChanges {
  xMm?: number
  yMm?: number
  widthMm?: number
  heightMm?: number
  rotation?: number
  visible?: boolean
  text?: string
  fontSize?: number
  extent?: QgisExtent
  scale?: number
  title?: string
}

/** Read a layout or apply one edit using the Studio interaction protocol. */
export type QgisLayoutCommand =
  | { action: 'inspect_layout'; layoutId: string }
  | {
    action: 'update_layout_item'
    layoutId: string
    itemId: string
    changes: QgisLayoutChanges
  }

type GuardedProjectRequest =
  | { action: 'switch'; projectPath: string }
  | { action: 'save' }
  | { action: 'recover_draft' | 'discard_draft'; draft: QgisDraftIdentity }
  | { action: 'render_map'; extent: QgisExtent }
  | QgisLayoutCommand

/** Session-scoped Studio operations available to the sidebar. */
export type QgisProjectRequest =
  | { action: 'status' | 'list_projects' }
  | { action: 'open'; projectPath: string }
  | (GuardedProjectRequest & { guard: QgisProjectGuard })

/** Refusal categories for project and layout operations. */
export type QgisProjectError = QgisInteractionError | 'DRAFT_STALE' | 'BUSY' | 'WRITE_UNKNOWN' | 'REFUSED'
  | 'UNTRUSTED_WORKSPACE' | 'NO_QGIS_PROJECT' | 'QGIS_VIEWER_UNAVAILABLE'

/** Studio reply containing current state, a project list or a revision-bound print layout preview. */
export type QgisProjectResult =
  | { ok: false; code: QgisProjectError }
  | { ok: true; kind: 'project'; project: QgisProject; frame: QgisFrame | null }
  | { ok: true; kind: 'project'; project: null; frame: null; code: 'NO_QGIS_PROJECT' }
  | {
    ok: true
    kind: 'projects'
    projects: string[]
    truncated: boolean
  } & ({ code?: never; fallbackMode?: never } | { code: 'QGIS_VIEWER_UNAVAILABLE'; fallbackMode: 'mode-b' })
  | {
    ok: true
    kind: 'layout'
    items: QgisLayoutItem[]
    png: string | null
  }
