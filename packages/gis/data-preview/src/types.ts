import type { QgisExtent, QgisLayer } from './qgis-interaction.ts'

export type * from './qgis-interaction.ts'
export type * from './qgis-project.ts'

/** Screen-renderable geometry components in the source CRS. */
export interface MapFeature {
  id: string
  shapes: { kind: 'point' | 'line' | 'polygon'; paths: number[][][] }[]
  properties: Record<string, string | number | boolean | null>
}

/** Bounded static preview. A thumbnail does not establish scientific validity. */
export interface GisPreview {
  name: string
  path: string
  sha256: string
  format: string
  image: string
  layers: { name: string; crs: string; featureCount: number | null }[]
  bbox?: number[]
  dimensions?: number[]
  renderedFeatures?: number
  vertices?: number
  /** Bounded screen geometry and attributes in the source CRS, only for GPKG. */
  map?: { crs: string; layers: { name: string; features: MapFeature[] }[] }
  bandCount?: number
  crs?: string | null
  resolution?: number[] | null
  noData?: number | string | null
  /** Printable vertical datum label declared by the source GeoTIFF. */
  verticalDatum?: string
  /** Finite valid nearest-thumbnail sample range, not full-dataset statistics. */
  range?: number[] | null
  scienceStatus?: string
  display?: string
  maskType?: string
  source: PreviewSource
}
/** Read-only preview or a safe, non-diagnostic refusal code. */
export type PreviewResult = { ok: true; value: GisPreview } | { ok: false; code: string }
/** A recorded GIS output candidate, verified against native call/result identity. */
export interface RecordedArtifact {
  sessionId: string
  callId: string
  tool: string
  path: string
  recordedHash: string | null
  trusted: boolean
  qc: string | null
}

/** Coordinate window in target CRS when supplied, otherwise the source CRS. */
export interface PreviewWindow {
  west: number
  south: number
  east: number
  north: number
}

/** Evidence tying displayed bytes to the recorded tool output. */
export interface PreviewSource {
  sessionId: string
  callId: string | null
  qc: string | null
  recordedHash: string | null
  verified: boolean
}

interface VectorRequest {
  revision: string
  layer: number
  requestId?: string
}

/** North-up target dimensions and row-major validity bits (MSB first, base64). */
export interface RasterGrid {
  width: number
  height: number
  validMask: string
}

/** Raster display options for a bounded preview. */
export interface RasterRequest {
  kind: 'raster'
  revision: string
  band?: number
  window?: PreviewWindow | null
  targetCrs?: string | null
  /** Requires a target CRS and a nonempty window. Overrides native sampling. */
  targetGrid?: RasterGrid
  maxWidth?: number
  maxHeight?: number
  bands?: number[]
  stretch?: { mode: 'minmax' | 'percentile' | 'histogram'; low?: number; high?: number }
  noDataMask?: 'transparent' | 'highlight'
  requestId?: string
}

/** All requests are bounded and scoped to one workspace file. */
export type DatasetPreviewRequest =
  | { kind: 'metadata' }
  | { kind: 'vector'; revision: string; layer: number; offset: number; window: PreviewWindow | null }
  | (VectorRequest & { kind: 'vector-viewport'; window: PreviewWindow | null; targetCrs?: string })
  | (VectorRequest & { kind: 'vector-attributes'; offset: number; limit?: number })
  | (VectorRequest & { kind: 'vector-feature'; fid: string | number; targetCrs?: string })
  | (VectorRequest & { kind: 'vector-feature-batch'; fids: string[]; attributeLimit: number })
  | RasterRequest

/** OSR horizontal units supported by the map scale. Geographic coordinates are in degrees. */
export type MapUnits = { kind: 'geographic' } | { kind: 'projected'; linearUnit: string; metersPerUnit: number }

/** Maximum features and vertices in a vector preview sample, shared by layer and composite views. */
export const vectorPreviewBudget = { features: 144, vertices: 4300 } as const

/** Raw values of one sampled band after masking, before stretching or combining channels. */
export interface RasterBandStats {
  band: number
  /** Inclusive value limits. Null means no valid sample. */
  range: [number, number] | null
  /** Counts for 32 equal-width bins. Constant values are counted in the first bin. */
  counts: number[]
  validPixels: number
  noData: string | null
}

/** Layer identity and extent reported by the data reader. */
export interface DatasetLayer {
  name: string
  crs: string
  crsKnown: boolean
  units: MapUnits | null
  /** OSR can reconstruct the same spatial reference from its authority code. */
  comparable: boolean
  geometry: string
  featureCount: number | null
  indexed: boolean
  bounds: PreviewWindow | null
}

/** Column metadata for a preview table. */
export interface DatasetField {
  name: string
  type: string
}

/** One bounded record from the selected layer. */
export interface DatasetRow {
  id: string
  values: (string | number | boolean | null)[]
}

/** A verified FID and extent, with attributes only when requested. */
export interface DatasetFeatureRecord {
  fid: string
  bounds: PreviewWindow | null
  attributes: Record<string, string | number | boolean | null>
}

/** Dataset metadata or a bounded vector or raster view. */
export type DatasetPreview =
  | {
    kind: 'metadata'
    schemaVersion: 2
    sha256: string
    scienceStatus: string
    source: PreviewSource
    name: string
    bytes: number
    revision: string
    format: string
    layers: DatasetLayer[]
    totalLayers: number
    raster: {
      width: number
      height: number
      bands: number
      bounds?: PreviewWindow | null
      crs: string
      resolution: number[] | null
      crsKnown: boolean
      units: MapUnits | null
      comparable: boolean
      noData: string | null
      dataType: string
    } | null
  }
  | {
    kind: 'vector'
    layer: number
    offset: number
    more: boolean
    fields: DatasetField[]
    totalFields: number
    rows: DatasetRow[]
    bounds: PreviewWindow | null
    features: MapFeature[]
    sampleLimited: boolean
  }
  | {
    kind: 'vector-viewport'
    features: MapFeature[]
    crs: string
    bounds: PreviewWindow | null
    renderedFeatures: number
    vertices: number
    sampleLimited: boolean
    requestId?: string | undefined
  }
  | {
    kind: 'vector-attributes'
    fields: DatasetField[]
    totalFields: number
    rows: DatasetRow[]
    more: boolean
    totalRows: number | null
    requestId?: string | undefined
  }
  | { kind: 'vector-feature'; feature: MapFeature | null; bounds: PreviewWindow | null; crs: string; requestId?: string | undefined }
  | { kind: 'vector-feature-batch'; features: DatasetFeatureRecord[]; requestId?: string | undefined }
  | {
    kind: 'raster'
    crs: string
    bounds: PreviewWindow | null
    bands: number[]
    /** One entry per rendered channel in band order, including repeated bands in RGB mode. */
    bandStats: RasterBandStats[]
    histogram: number[][]
    scienceStatus: string
    requestId?: string | undefined
    band: number
    image: string
    /** Packed like RasterGrid.validMask, independent of highlight styling. */
    validMask: string
    coverage: 'valid' | 'no-overlap' | 'all-nodata'
    sampledWidth: number
    sampledHeight: number
    dataType: string
    noData: string | null
    range: number[] | null
    overviews: number
  }

/** Dataset view or a safe error code for the client. */
export type DatasetPreviewResult = { ok: true; value: DatasetPreview } | { ok: false; code: string }

/** Session-authorized, hash-bound self-contained HTML for an opaque sandbox. */
export type ViewerDeliveryResult =
  | { ok: true; html: string; sha256: string }
  | { ok: false; code: 'PATH_DENIED' | 'SESSION_DENIED' | 'REVISION_MISMATCH' | 'INPUT_CHANGED' | 'CANCELLED' }

/** Rendering controls for one raster in a preview comparison. */
export interface RasterSelection {
  path: string
  sha256: string
  bands: number[]
  window: PreviewWindow | null
  stretch: { mode: 'minmax' | 'percentile' | 'histogram'; low?: number; high?: number }
  noDataMask: 'transparent' | 'highlight'
}

/** A desktop v1 hit, preserving signed 64-bit identifiers without rounding. */
export interface QgisSelectionIdentity {
  revision: number
  layerId: string
  dataDigest: string
  fid: number | string
  fids?: (number | string)[] | undefined
}

/** A page in a verified selection. The original intent and a fresh host receipt are required to read it. */
export interface SelectionDetailReference {
  version: string
  offset: number
}

/** Client intent. The server derives layer names, attributes, extents and rendering ranges. */
export type SelectionIntent =
  | ({ kind: 'qgis' } & QgisSelectionIdentity)
  | {
    kind: 'vector'
    path: string
    sha256: string
    layer: number
    fids: string[]
    revision?: string
    detail?: SelectionDetailReference
  }
  | { kind: 'raster'; left: RasterSelection; right?: RasterSelection; mode: 'single' | 'swipe' | 'side-by-side'; position: number }
  | { kind: 'pick'; path: string; sha256: string; objectId: string; pickXyz: number[] }

/** Safe reasons a preview selection cannot be added to a Session draft. */
export type SelectionFailure = 'EXPIRED' | 'STALE' | 'SESSION_DENIED' | 'INVALID_GEOMETRY' | 'UNAVAILABLE'

/** Opaque Session receipt with a deadline in milliseconds since the Unix epoch. */
export type SelectionResult =
  | { ok: true; nonce: string; expiresAt: number; detailReference?: SelectionDetailReference }
  | { ok: false; code: SelectionFailure }

/** Client draft insertion result. Only the composer receives the nonce. */
export type SelectionAttachResult =
  | Omit<Extract<SelectionResult, { ok: true }>, 'nonce'>
  | Extract<SelectionResult, { ok: false }>

/** A click on the currently displayed Studio frame, in image pixels. */
export interface QgisPixel {
  projectRevision: number
  requestSeq: number
  x: number
  y: number
}

/** Only visible vector layers can supply a click-back hit. Owner frames can also expose layer controls. */
export interface QgisFrame {
  projectRevision: number
  requestSeq: number
  png: string
  sha256: string
  layers: { layerId: string; dataDigest: string }[]
  selection: QgisSelectionIdentity | null
  interaction?: {
    width: number
    height: number
    extent: QgisExtent
    layers: QgisLayer[]
    dirty?: boolean
  }
}

/** A stale or unauthorized project supplies no viewer data. */
export type QgisFrameResult = { ok: true; frame: QgisFrame } | { ok: false }

/** Desktop connection details stay with the authenticated parent, outside the iframe. */
export interface QgisTicket {
  backend: 'xpra' | 'vnc'
  url: string
  protocols: string[]
  expiresAt: number
  viewer: { sandbox: string; referrerPolicy: string; headers: Record<string, string> }
}

/** The launch result contains no credentials. Only a ticket request can return protocols. */
export type QgisDesktopResult = { ok: true; backend: 'xpra' | 'vnc'; ticket?: QgisTicket } | { ok: false }

/** Per-page cryptographically random UUID v4. Keep it private to the controller instance. */
export interface ComputerUseController { controllerInstanceId: string }

/** Mode A project identity. Use desktopGeneration as qgisDesktop's leaseGeneration. */
export interface ComputerUseDesktop { projectId: string; desktopGeneration: number }

/** Acquire control over one observed Mode A generation. */
export interface ComputerUseAcquire extends ComputerUseController, ComputerUseDesktop {}

/** Controller identity and the distinct generation returned by acquireLease. */
export interface ComputerUseGuard extends ComputerUseController { leaseGeneration: number }

/** A single operation on the full PNG. Type sends literal single-line text up to 512 UTF-16 units. */
export type ComputerUseTarget =
  | { actionCategory: 'click'; x: number; y: number }
  | { actionCategory: 'type'; text: string }
  | { actionCategory: 'hotkey'; key: 'Escape' | 'Tab' | 'Enter' | 'Left' | 'Right' | 'Up' | 'Down' }

/** Propose one target on the displayed QGF1 frame, using its lowercase hexadecimal SHA-256. */
export interface ComputerUseProposal extends ComputerUseGuard {
  frameDigest: string
  target: ComputerUseTarget
}

/** Echo the pending opaque nonce to approve or reject exactly that proposal. */
export interface ComputerUseDecision extends ComputerUseGuard { nonce: string }

/** Controller-only preview. Expiry is Unix milliseconds and no text or image bytes are returned. */
export interface ComputerUsePending {
  nonce: string
  expiresAt: number
  frameDigest: string
  targetSpecDigest: string
  preview: Exclude<ComputerUseTarget, { actionCategory: 'type' }> | { actionCategory: 'type'; length: number }
}

/** A held lease with a null leaseGeneration belongs to another controller. */
export interface ComputerUseStatus {
  desktop: ComputerUseDesktop | null
  held: boolean
  leaseGeneration: number | null
  revokedGeneration: number
  emergencyStopped: boolean
  executing: boolean
  pending: ComputerUsePending | null
}

/** Redacted in-memory audit entry for the current Session. */
export interface ComputerUseAudit {
  timestamp: number
  leaseGeneration: number | null
  event: 'acquired' | 'released' | 'revoked' | 'proposed' | 'rejected' | 'expired' | 'stale' | 'executing'
    | 'executed' | 'unavailable' | 'unknown' | 'stopped'
  actionCategory: ComputerUseTarget['actionCategory'] | null
}

/** Only getAuditLog includes entries. Refresh status after a refusal and never retry a consumed decision. */
export type ComputerUseResult =
  | { ok: true; status: ComputerUseStatus; entries?: ComputerUseAudit[] }
  | {
    ok: false
    code: 'DENIED' | 'INVALID_INPUT' | 'BUSY' | 'STALE_LEASE' | 'STALE_FRAME' | 'INVALID_APPROVAL'
      | 'EMERGENCY_STOPPED' | 'EXECUTOR_UNAVAILABLE' | 'OUTCOME_UNKNOWN' | 'UNAVAILABLE'
  }
