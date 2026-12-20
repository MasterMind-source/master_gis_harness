import { z } from 'zod'
import { operatorConfigSchema } from './operator.ts'

const id = z.string().max(96).regex(/^gis-[a-z0-9]+(?:-[a-z0-9]+)*$/u)
const rowId = z.string().min(1).max(96).regex(/^[a-zA-Z0-9_-]+$/u)
const packageName = z.string().max(128).regex(/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/u)
const scope = z.object({ kind: z.literal('profile'), id: z.string().min(1).max(96) }).strict()
const ids = z.array(id).max(128).refine(values => new Set(values).size === values.length)
const binding = z.object({ bundle: packageName, rowId, moduleName: packageName }).strict()
const readiness = z.enum(['not-required', 'ready', 'unavailable', 'unknown'])
const row = z.object({ id, binding: binding.nullable(), requires: ids, optional: ids, readiness }).strict()
export const configSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.string().min(1).max(96).regex(/^[a-zA-Z0-9_.-]+$/u),
  entries: z.array(row).min(1).max(128),
  extensions: operatorConfigSchema.optional(),
}).strict()
export const scopeSchema = scope
export const intentSchema = z.object({
  scope, expectedSnapshot: z.string().regex(/^[a-f0-9]{64}$/u),
  enable: ids, disable: ids,
}).strict().refine(intent => intent.enable.length + intent.disable.length > 0
  && !intent.enable.some(id => intent.disable.includes(id)))

/** Operator-owned version 1 mapping and logical dependency facts. */
export type Config = z.infer<typeof configSchema>
/** Current profile identity. */
export type ProfileScope = z.infer<typeof scopeSchema>
/** Logical GIS bundle selection preview. */
export type ActivationIntent = z.infer<typeof intentSchema>
export type Row = z.infer<typeof row>

/** Safe, independent Host observations for one configured GIS identity. */
export interface ActivationState {
  id: string
  binding: Row['binding']
  readiness: Row['readiness']
  bundle: {
    availability: 'installation' | 'profile' | 'missing'
    profileDeclared: boolean
    selected: boolean
    started: boolean
    declaredRow: 'matched' | 'ambiguous' | 'missing'
    separateRow: boolean
    protected: boolean
    error: string | null
    version: string | null
  } | null
  loader: { enabled: boolean; phase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null } | null
}

/** An observation of the approved GIS scope and native profile state. */
export interface ActivationSnapshot {
  schemaVersion: 1
  scope: ProfileScope
  mappingRevision: string
  mappingSha256: string
  snapshotId: string
  entries: ActivationState[]
  nativeHmrObserved: boolean
  liveSessionCount: number
  impact: 'all-sessions-using-profile'
}

/** Diagnostic codes for the current immutable intent and native observations. */
export type DiagnosticCode =
  | 'UNKNOWN_PLUGIN' | 'DEPENDENCY_MISSING' | 'DEPENDENCY_CYCLE' | 'DEPENDENCY_IN_USE'
  | 'OPTIONAL_UNAVAILABLE' | 'UNMAPPED_PLUGIN' | 'BUNDLE_UNAVAILABLE' | 'BUNDLE_ERROR'
  | 'BUNDLE_MAPPING_CONFLICT' | 'BUNDLE_PROTECTED' | 'BUNDLE_HAS_OTHER_ROWS'
  | 'BACKEND_NOT_READY' | 'LOADER_INACTIVE'

/** A diagnostic relates to an approved logical ID, with an optional dependency ID. */
export interface ActivationDiagnostic {
  code: DiagnosticCode
  id: string
  related: string | null
  level: 'blocker' | 'warning'
}

/** A review-only change to saved bundle selection. */
export interface ActivationOperation {
  id: string
  bundle: string
  selection: 'enable' | 'disable'
}

/** A deterministic preview over a single native snapshot. */
export interface ActivationPreview {
  schemaVersion: 1
  snapshotId: string
  scope: ProfileScope
  disposition: 'review-only'
  ready: boolean
  requested: { enable: string[]; disable: string[] }
  requiredClosure: string[]
  operations: ActivationOperation[]
  diagnostics: ActivationDiagnostic[]
  application: 'none' | 'restart-required' | 'unknown'
  impact: ActivationSnapshot['impact']
  liveSessionCount: number
}

type ErrorCode = 'INVALID_MAPPING' | 'INVALID_INTENT' | 'UNSUPPORTED_SCOPE' | 'STALE_SNAPSHOT' | 'HOST_UNAVAILABLE' | 'CANCELLED' | 'UNSUPPORTED_TOOL' | 'STALE_ADMISSION' | 'PROFILE_BUSY' | 'NOT_READY'

/** A sanitized Host-only request, configuration or state error. */
export class ActivationError extends Error {
  /** @param code - Stable activation preview error code. */
  constructor(readonly code: ErrorCode) {
    super(code)
    this.name = 'ActivationError'
  }
}
