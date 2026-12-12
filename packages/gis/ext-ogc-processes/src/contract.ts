import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const tool = 'gis_ext_ogc_processes.execute'
export const profileRef = 'approved_raster_subset_v1'
export const remoteProcess = 'approved-raster-subset'
export const bboxCrs = 'OGC:CRS84'
export const ref = /^[a-z][a-z0-9_-]{0,63}$/u
export const outputName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
export const hashSyntax = /^[0-9a-f]{64}$/u
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
export const parameters = {
  endpointRef: text,
  profileRef: { ...text, const: profileRef },
  schemaRevision: text,
  inputs: { type: 'object', required: true, additionalProperties: false, properties: {
    assetRef: text,
    bbox: { type: 'array', required: true, items: { type: 'number' }, description: 'An approved edge-aligned CRS84 extent [west,south,east,north].' },
    bboxCrs: { ...text, const: bboxCrs },
  } },
  mode: { ...text, const: 'sync' },
  outputDir: { ...text, description: 'The approved unused directory name below Session runs.' },
  approvalRef: { ...text, description: 'The Host approval for this Session, exact bbox and output directory.' },
} as const satisfies ParameterSchemaSpec

/** Contract for the approved synchronous subset request. */
export type Args = InferArgs<typeof parameters>

const grid = { type: 'object', required: true, additionalProperties: false, properties: {
  width: integer, height: integer, pixelCount: integer,
  transform: { type: 'array', required: true, items: { type: 'number' } },
  unit: { ...text, enum: ['m', 'UNKNOWN'] },
} } as const

export const output = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true },
  tool: { ...text, const: tool }, profileRef: { ...text, const: profileRef },
  endpointRef: text, schemaRevision: text, assetRef: text, sourceRevision: text,
  sessionId: text, callId: text, mode: { ...text, const: 'sync' }, bboxCrs: { ...text, const: bboxCrs },
  grid, output: text, outputSha256: text, bytes: integer, receipt: text, receiptSha256: text,
  qc: { ...text, const: 'PASS' }, scientificValidation: { ...text, const: 'UNVERIFIED' },
} } as const satisfies ValueSchemaSpec

const messages = {
  INVALID_ARGUMENT: 'Use the pinned subset profile, CRS84, a finite aligned bbox and the approved new output name.',
  APPROVAL_REQUIRED: 'Use a current Host approval for this Session, exact bbox and output name.',
  APPROVAL_CONSUMED: 'Review the recorded submission before issuing a new approval.',
  ENDPOINT_NOT_APPROVED: 'Use the configured loopback HTTPS endpoint.',
  SCHEMA_DRIFT: 'Review the pinned OGC conformance, OpenAPI and process description.',
  BACKEND_UNAVAILABLE: 'Check the approved HTTPS service, certificate and GDAL deployment.',
  PATH_DENIED: 'Use the approved writable Session workspace and runs directory.',
  ASSET_CHANGED: 'Check the read-only reference raster against its approved SHA-256.',
  GRID_UNSUPPORTED: 'Use a complete edge-aligned rectangle of at most 4096 cells within the approved CRS84 grid.',
  SUBMISSION_UNKNOWN: 'The synchronous result was interrupted. Review service state before submitting again.',
  RESPONSE_UNSUPPORTED: 'The service returned a response outside the approved synchronous GeoTIFF contract.',
  OUTPUT_LIMIT: 'The service response exceeded its byte budget.',
  OUTPUT_EXISTS: 'Use an unused output directory.',
  QC_FAILED: 'The received GeoTIFF did not match the approved source window.',
  CANCELLED: 'The call was cancelled before submission or after the result arrived.',
  TIMEOUT: 'The local checks did not finish within the configured budget.',
  RECOVERY_REQUIRED: 'Review service and publication state before retrying.',
  BUSY: 'Wait for the active OGC call to finish.',
} as const

/** Stable, sanitized failures surfaced by the native tool registry. */
export type Code = keyof typeof messages

/** @param code - stable failure code. @returns Never, this always throws. */
export function fail(code: Code): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

/** @param error - observed failure. @returns Whether its message is safe to expose. */
export function isRecipeError(error: unknown): error is Error & { code: Code } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)
}

/** @param data - UTF-8 text or bytes. @returns Lowercase SHA-256. */
export function digest(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** @param value - purported CRS84 extent. @returns Whether bounds are finite, ordered and in range. */
export function validBbox(value: number[]) {
  const [west, south, east, north] = value
  return value.length === 4 && typeof west === 'number' && typeof east === 'number' &&
    typeof south === 'number' && typeof north === 'number' && value.every(Number.isFinite) &&
    -180 <= west && west < east && east <= 180 && -90 <= south && south < north && north <= 90
}
export const schemaHash = digest(JSON.stringify({ parameters, output }))
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('PASS'), width: z.number().int().positive(), height: z.number().int().positive(),
    pixelCount: z.number().int().min(1).max(4096), transform: z.array(z.number()).length(6), unit: z.enum(['m','UNKNOWN']) }),
  z.strictObject({ status: z.enum(['GRID_UNSUPPORTED','QC_FAILED']) }),
])
