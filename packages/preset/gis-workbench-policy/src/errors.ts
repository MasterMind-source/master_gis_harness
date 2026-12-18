/** Stable failure codes shared by GIS Host consumers. */
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Guidance for the caller after a GIS tool failure. */
export type GisRetryPolicy = 'no-auto-retry' | 'correct-input'

/** Known GIS failure codes and their caller retry policies. */
export const gisRetryPolicies = {
  CANCELLED: 'no-auto-retry',
  PATH_DENIED: 'no-auto-retry',
  PERMISSION_DENIED: 'no-auto-retry',
  OUTCOME_UNKNOWN: 'no-auto-retry',
  RECOVERY_REQUIRED: 'no-auto-retry',
  OUTPUT_CONFLICT: 'no-auto-retry',
  OUTPUT_EXISTS: 'no-auto-retry',
  CRS: 'correct-input',
  UNSUPPORTED_CRS: 'correct-input',
  UNIT: 'correct-input',
  RANGE: 'correct-input',
  INVALID_ARGUMENT: 'correct-input',
  GPKG_FORMAT: 'correct-input',
  INPUT_SIZE: 'correct-input',
  GIS_DELIVERY_MAP_INPUTS: 'correct-input',
  INVALID_ARGS: 'correct-input',
  INVALID_INPUT: 'correct-input',
  SCHEMA_INVALID: 'correct-input',
  CRS_MISSING: 'correct-input',
  CRS_MISMATCH: 'correct-input',
  CRS_GEOGRAPHIC_UNSUPPORTED: 'correct-input',
} as const satisfies Record<string, GisRetryPolicy>

/** A supported GIS failure code. */
export type GisErrorCode = keyof typeof gisRetryPolicies

/**
 * Recover the retry policy from a native tool result or Session error code.
 * @param code - Structured failure code recorded by DSH, when available.
 * @returns The declared policy, or a stop for an unclassified outcome.
 */
export function gisRetryPolicyFor(code: string | undefined): GisRetryPolicy {
  if (code === undefined || !Object.hasOwn(gisRetryPolicies, code)) return 'no-auto-retry'
  return gisRetryPolicies[code as GisErrorCode]
}

/** GIS failure with a machine-readable code preserved by the native tool pipeline. */
export class GisHarnessError extends HarnessError {
  /** Conditions under which the caller may repeat the operation. */
  readonly retryPolicy: GisRetryPolicy

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.retryPolicy = gisRetryPolicyFor(code)
  }
}
