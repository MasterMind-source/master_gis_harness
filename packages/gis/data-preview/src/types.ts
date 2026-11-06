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
  bandCount?: number
  crs?: string | null
  resolution?: number[] | null
  noData?: number | string | null
  /** Finite valid nearest-thumbnail sample range, not full-dataset statistics. */
  range?: number[] | null
  scienceStatus?: string
  display?: string
  maskType?: string
  source: { sessionId: string; callId: string | null; qc: string | null }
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
