import type { HardwareGuidance } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import type { FsVersion } from '@deepseek-ai/dsh-fs'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

/** Metadata keys that can be projected without parsing a professional file. */
export type ContextField =
  | 'geometry' | 'crs' | 'axisOrder' | 'horizontalUnit' | 'verticalDatum' | 'dimensions'
  | 'extent' | 'fields' | 'bands' | 'noData' | 'qc' | 'limitations'

/** How the fact owner associated a reference with the current task. */
export type ContextSelection = 'selected' | 'dependency' | 'project-result' | 'related-metadata'

/** A source-owned observation about the named file revision. */
export interface ContextObservation {
  readonly field: ContextField
  /** Literal metadata, including any units and scientific qualifiers. */
  readonly value: string
  readonly source: {
    /** Distinguish a checked fact from a user statement. */
    readonly kind: 'inspection' | 'user'
    /** Source-owned identifier for the receipt or statement. */
    readonly ref: string
    /** Observation time in Unix milliseconds. */
    readonly observedAt: number
  }
}

/** A file explicitly associated with a Session by a trusted fact owner. */
export interface ContextCandidate {
  /** Stable identifier within this Session's fact source. */
  readonly id: string
  /** Session workspace-relative file path using slash-delimited components. */
  readonly relativePath: string
  readonly kind: 'metadata' | 'vector' | 'raster' | 'artifact' | 'evidence'
  readonly selection: ContextSelection
  readonly facets?: readonly string[]
  /** Native filesystem revision of the source at the time of the observations. */
  readonly expectedVersion?: FsVersion
  readonly observations?: readonly ContextObservation[]
}

/** Query confined to the current Session's authorized references. */
export interface ContextRequest {
  readonly candidates: readonly ContextCandidate[]
  readonly taskFacets: readonly string[]
  readonly requiredFields: readonly ContextField[]
  readonly optionalFields?: readonly ContextField[]
  readonly maxItems: number
  /** Maximum bytes for the complete UTF-8 JSON snapshot. */
  readonly maxBytes: number
}

/** The live owner's grant for a reference and its supplied observations. */
export type ContextAuthorize = (
  session: Session,
  candidate: ContextCandidate,
  signal: AbortSignal,
) => boolean | Promise<boolean>

/** A field's state and its attributable, literal observations. */
export interface ContextFieldResult {
  readonly field: ContextField
  readonly state: 'KNOWN' | 'UNKNOWN' | 'STALE' | 'CONFLICT'
  readonly observations: readonly ContextObservation[]
}

/** One ranked reference and its version-bound field projection. */
export interface ContextItem {
  readonly id: string
  readonly relativePath: string
  readonly kind: ContextCandidate['kind']
  readonly selection: ContextSelection
  readonly matchedFacets: readonly string[]
  readonly file: {
    readonly expectedVersion?: FsVersion
    readonly version?: FsVersion
    readonly bytes?: number
    readonly freshness: 'CURRENT' | 'STALE' | 'UNKNOWN'
  }
  readonly fields: readonly ContextFieldResult[]
}

/** Count of unresolved required fields, including those on budget-omitted references. */
export interface ContextGap {
  readonly field: ContextField
  readonly unknown: number
  readonly stale: number
  readonly conflict: number
}

/** Complete projection for one live Session, with counts for withheld references. */
export interface ContextSnapshot {
  readonly schemaVersion: 1
  readonly snapshotId: string
  readonly scope: {
    readonly sessionId: SessionId
    readonly workspaceRef: string
  }
  readonly status: 'READY' | 'PARTIAL' | 'NEEDS_INPUT' | 'STALE' | 'BLOCKED'
  readonly freshness: 'CURRENT' | 'STALE' | 'UNKNOWN'
  /** Current placement guidance when the advisor is mounted and the envelope has room. */
  readonly hardwareGuidance?: HardwareGuidance
  readonly items: readonly ContextItem[]
  readonly gaps: readonly ContextGap[]
  readonly omitted: {
    readonly unauthorized: number
    readonly itemLimit: number
    readonly byteBudget: number
  }
}
