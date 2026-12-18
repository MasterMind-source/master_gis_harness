/** GIS projections preserve each subsystem's native lifecycle and error identity. */
import { z } from 'zod'
import { gisCapability } from './capabilities.ts'

/** Common status values for GIS views. A completed batch can include failed items. */
export const GisStatus = {
  queued: 'QUEUED', running: 'RUNNING', stopping: 'STOPPING', completed: 'COMPLETED',
  succeeded: 'SUCCEEDED', cancelled: 'CANCELLED', failed: 'FAILED', paused: 'PAUSED',
  quarantined: 'QUARANTINED', skipped: 'SKIPPED', aborted: 'ABORTED', unknown: 'UNKNOWN',
} as const
/** A shared GIS view of the native execution state. */
export type GisStatus = typeof GisStatus[keyof typeof GisStatus]

/**
 * Normalize the batch state for GIS consumers.
 * @param status - Stored batch or item state.
 * @returns A common status, retaining unknown outcomes.
 */
export function batchStatus(status: unknown): GisStatus {
  return Object.values(GisStatus).find(value => value === status) ?? GisStatus.unknown
}

/** Only these error identities can enter the isolated watchdog protocol. */
export const watchdogPolicies = {
  MISSING_CRS: 'quarantine', RASTER_DIMENSION_EXCEEDED: 'review', INVALID_GEOMETRY: 'review',
  IO_TIMEOUT: 'retry-read', TOOL_TRANSIENT_FAILURE: 'retry-read',
  UNKNOWN_PUBLICATION: 'pause', BUDGET_EXCEEDED: 'pause',
} as const
type WatchdogCode = keyof typeof watchdogPolicies
/** Accepted machine codes on the watchdog wire. */
export const watchdogCodes = z.enum(Object.keys(watchdogPolicies) as WatchdogCode[])

/** Guidance for the caller after a GIS tool failure. */
export type GisRetryPolicy = 'no-auto-retry' | 'correct-input'
const stop = { retry: 'no-auto-retry' } as const
const correct = { retry: 'correct-input' } as const
const ambiguous = { ...stop, watchdog: 'UNKNOWN_PUBLICATION' } as const
const missing = { ...correct, watchdog: 'MISSING_CRS' } as const

/** Structured failure identity, caller guidance and optional batch routing. */
export const GisErrorTaxonomy = {
  CANCELLED: stop, PATH_DENIED: stop, PERMISSION_DENIED: stop, OUTPUT_CONFLICT: stop, OUTPUT_EXISTS: stop,
  OUTCOME_UNKNOWN: ambiguous, RECOVERY_REQUIRED: ambiguous, PUBLICATION_UNKNOWN: ambiguous, UNKNOWN_PUBLICATION: ambiguous,
  CRS: correct, UNSUPPORTED_CRS: correct, UNIT: correct, RANGE: correct, INVALID_ARGUMENT: correct,
  GPKG_FORMAT: correct, INPUT_SIZE: correct, GIS_DELIVERY_MAP_INPUTS: correct, INVALID_ARGS: correct,
  INVALID_INPUT: correct, SCHEMA_INVALID: correct, CRS_MISSING: missing, MISSING_CRS: missing,
  CRS_MISMATCH: correct, CRS_GEOGRAPHIC_UNSUPPORTED: correct,
  TIMEOUT: { ...stop, watchdog: 'IO_TIMEOUT' }, IO_TIMEOUT: { ...stop, watchdog: 'IO_TIMEOUT' },
  TOOL_TRANSIENT_FAILURE: { ...stop, watchdog: 'TOOL_TRANSIENT_FAILURE' },
  INVALID_GEOMETRY: { ...correct, watchdog: 'INVALID_GEOMETRY' },
  RASTER_DIMENSION_EXCEEDED: { ...correct, watchdog: 'RASTER_DIMENSION_EXCEEDED' },
  BUDGET_EXCEEDED: { ...stop, watchdog: 'BUDGET_EXCEEDED' },
  OOM: stop, RESOURCE_LIMIT: stop, WORKFLOW_ERROR: stop, JOB_FAILED: stop,
} as const satisfies Record<string, { retry: GisRetryPolicy; watchdog?: WatchdogCode }>

/** A supported GIS failure code. */
export type GisErrorCode = keyof typeof GisErrorTaxonomy
/** Compatibility view for native error consumers. */
export const gisRetryPolicies = Object.fromEntries(
  Object.entries(GisErrorTaxonomy).map(([code, row]) => [code, row.retry]),
) as { readonly [K in GisErrorCode]: typeof GisErrorTaxonomy[K]['retry'] }

/**
 * Recognize native failures listed in the GIS taxonomy.
 * @param code - Structured native failure.
 * @returns The known identity or undefined for an unclassified outcome.
 */
export function gisErrorCode(code: unknown): GisErrorCode | undefined {
  return typeof code === 'string' && Object.hasOwn(GisErrorTaxonomy, code) ? code as GisErrorCode : undefined
}

/**
 * Look up retry guidance for a failed call.
 * @param code - Structured native failure.
 * @returns Caller guidance, stopping on unknown outcomes.
 */
export function gisRetryPolicyFor(code: string | undefined): GisRetryPolicy {
  const key = gisErrorCode(code)
  return key ? gisRetryPolicies[key] : 'no-auto-retry'
}

/**
 * Map a native failure to a supported watchdog action.
 * @param code - Structured native failure.
 * @returns Audited watchdog identity if available.
 */
export function watchdogCode(code: unknown): WatchdogCode | undefined {
  const key = gisErrorCode(code)
  const row = key && GisErrorTaxonomy[key]
  return row && 'watchdog' in row ? row.watchdog : undefined
}

const count = z.int().positive()
const fields = { width: count, height: count, cellCount: count, maxCells: count }
/** Only these numeric fields may cross the watchdog wire. */
export const watchdogMetrics = z.object(fields).partial()
const counts = z.object(fields)
  .refine(m => m.cellCount > m.maxCells && m.cellCount % (m.width * m.height) === 0)

/**
 * Project a native failure without forwarding arbitrary worker data.
 * @param tool - Invoked operation.
 * @param info - Native failure fields.
 * @returns Only declared, checked numeric telemetry.
 */
export function batchFailure(
  tool: string,
  info?: { code?: string; metrics?: unknown; publicationOutcome?: string },
): { readonly ok: false; readonly code: string } & Readonly<Partial<z.infer<typeof counts>>> {
  if (info?.publicationOutcome === 'unknown') return { ok: false, code: 'UNKNOWN_PUBLICATION' } as const
  const rule = gisCapability(tool)?.batch
  if (rule && info?.code === rule.limitCode) {
    const metrics = counts.safeParse(info.metrics)
    if (metrics.success) return { ok: false, code: rule.exceeded, ...metrics.data } as const
  }
  return { ok: false, code: info?.code ?? 'UNKNOWN' } as const
}

/**
 * Check required fields and explicit failure flags in a batch result.
 * @param tool - Invoked operation.
 * @param value - Native tool result.
 * @returns Failure code for a declared missing field or explicit refusal.
 */
export function batchResultCode(tool: string, value: Record<string, unknown>): string | undefined {
  const rule = gisCapability(tool)?.batch
  if (value.success === false) return typeof value.code === 'string' ? value.code : 'UNKNOWN'
  if (rule && (rule.requiredFields.some(key => value[key] === null || value[key] === '') ||
    watchdogCode(value.code) === rule.missing)) return rule.missing
}
