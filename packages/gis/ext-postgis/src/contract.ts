import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { recipeFields, recipeReceiptFields } from './recipes.ts'

export const tool = 'gis_ext_postgis.query'
export const queryId = 'points_within_radius_v1'
export const srid = 26918
export const reference = /^[a-z][a-z0-9_-]{0,63}$/u
export const hashSyntax = /^[0-9a-f]{64}$/u
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const

const legacyParameters = {
  queryId: { ...text, const: queryId },
  datasetRef: { ...text, description: 'The approved point dataset reference.' },
  center: { type: 'array', required: true, items: { type: 'number' }, description: '[easting, northing] in EPSG:26918 metres.' },
  srid: { ...integer, const: srid },
  radiusM: { type: 'number', required: true, description: 'Positive radius of up to 10000 metres.' },
  limit: { ...integer, description: 'Maximum returned IDs, from 1 to 1000.' },
  output: { ...text, description: 'Unused directory name within the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

/** Existing query parameters and optional Recipe selectors. */
export const parameters = { ...legacyParameters, ...recipeFields } as const satisfies ParameterSchemaSpec

/** Parameters for an authorized point query. */
export type Args = InferArgs<typeof parameters>

const legacyOutput = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true },
  tool: { ...text, const: tool }, queryId: { ...text, const: queryId },
  sessionId: text, callId: text, connectionRef: text, datasetRef: text, datasetRevision: text,
  srid: { ...integer, const: srid }, unit: { ...text, const: 'm' },
  matchedIds: { type: 'array', required: true, items: { type: 'string' } },
  returnedCount: integer, truncated: { type: 'boolean', required: true }, checkedPoints: integer,
  output: text, receipt: text, outputSha256: text, receiptSha256: text,
  qc: { ...text, const: 'PASS' }, scientificValidation: { ...text, const: 'UNVERIFIED' },
} } as const satisfies ValueSchemaSpec

/** Legacy point result with optional Recipe identity. */
export const output = { ...legacyOutput, properties: { ...legacyOutput.properties, ...recipeReceiptFields } } as const

const messages = {
  INVALID_ARGUMENT: 'Use the fixed point-radius query, EPSG:26918, a finite center, a bounded radius and limit, and an unused output name.',
  INVALID_PARAMETERS: 'Supply the declared Recipe parameters within their bounds.',
  CAPABILITY_NOT_APPROVED: 'Select a Recipe for an approved PostGIS query.',
  ASSET_SNAPSHOT_DRIFT: 'Check the pinned Recipe pack and immutable snapshot digest.',
  PATH_DENIED: 'Use the authorized writable Session workspace and runs directory.',
  DATASET_NOT_APPROVED: 'Use the point dataset authorized for this deployment.',
  DATASET_CHANGED: 'The point relation or its approved ordered coordinates changed.',
  AUTHORIZATION_DENIED: 'Check the scoped PostgreSQL role, dataset and function grants.',
  OUTPUT_EXISTS: 'Choose an unused output directory.',
  BACKEND_UNAVAILABLE: 'Check the approved PostgreSQL socket and pinned client and extension versions.',
  BUDGET_EXCEEDED: 'Use an approved dataset with at most 10000 points.',
  QUERY_FAILED: 'The parameterized point query failed.',
  OUTPUT_QC_FAILED: 'The PostGIS result or its saved files failed readback.',
  TIMEOUT: 'The point query exceeded its time budget.',
  CANCELLED: 'The read-only query stopped before publication.',
  REMOTE_STATE_UNKNOWN: 'Verify the database operation ended before retrying.',
  RECOVERY_REQUIRED: 'Check the database connection and publication state before retrying.',
  BUSY: 'Wait for the active point query to finish.',
} as const

/** Stable errors from the query worker and publication. */
export type Code = keyof typeof messages

/** @param code - stable failure code. @returns Never, this always throws. */
export function fail(code: Code): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

/** @param error - a caught failure. @returns Whether the failure is safe to show the caller. */
export function isRecipeError(error: unknown): error is Error & { code: Code } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)
}

/** @param value - bytes or UTF-8 text. @returns Lowercase SHA-256. */
export function digest(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export const schemaHash = digest(JSON.stringify({ parameters: legacyParameters, output: legacyOutput }))
/** Parameter and output schema identity for explicit Recipe queries. */
export const recipeSchemaHash = digest(JSON.stringify({ parameters, output }))
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ready'), backend: z.strictObject({
      postgres: z.literal(180006), postgis: z.literal('3.6.4'), driver: z.literal('3.2.13'), libpq: z.literal(180000),
    }), templateHash: z.string().regex(hashSyntax),
  }),
  z.strictObject({
    status: z.literal('ok'), ids: z.array(z.string().regex(/^-?(?:0|[1-9][0-9]{0,18})$/u)).max(1000),
    checkedPoints: z.number().int().min(0).max(10_000), truncated: z.boolean(),
    recipe: z.strictObject({
      recipeAlgorithm: z.string(), assetSnapshotDigest: z.string().regex(hashSyntax),
      recipeSha256: z.string().regex(hashSyntax), templateHash: z.string().regex(hashSyntax),
    }).optional(),
  }),
  z.strictObject({
    status: z.literal('error'), code: z.enum([
      'DATASET_CHANGED', 'AUTHORIZATION_DENIED', 'BACKEND_UNAVAILABLE', 'BUDGET_EXCEEDED',
      'QUERY_FAILED', 'OUTPUT_QC_FAILED', 'TIMEOUT', 'CANCELLED', 'REMOTE_STATE_UNKNOWN',
      'INVALID_ARGUMENT', 'INVALID_PARAMETERS', 'CAPABILITY_NOT_APPROVED', 'ASSET_SNAPSHOT_DRIFT',
    ]),
  }),
])
