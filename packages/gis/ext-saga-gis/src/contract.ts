import { recipeFields, recipeReceiptFields } from './recipes.ts'
import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const tool = 'gis_ext_saga_gis.run'
export const algorithmId = 'grid_filter:0:smooth_circle'
export const nodataPolicy = 'STRICT_VALID_NEIGHBOURHOOD'
export const crs = 'EPSG:26918'
export const noData = -16_777_216
export const backendFiles = {
  binary: 'bin/saga_cmd',
  api: 'lib/libsaga_api.so.9',
  module: 'tools/libgrid_filter.so',
} as const

const text = { type: 'string', required: true } as const
const num = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const legacyParameters = {
  algorithmId: { ...text, const: algorithmId },
  input: { ...text, description: 'Approved Session-relative Float32 GeoTIFF path.' },
  outputDir: { ...text, description: 'Unused directory name under the Session runs directory.' },
  radiusCells: { ...integer, description: 'Circular radius from 1 to 5 cells.' },
  nodataPolicy: { ...text, const: nodataPolicy },
} as const satisfies ParameterSchemaSpec

/** Legacy input fields with optional snapshot selection. */
export const parameters = { ...legacyParameters, ...recipeFields } as const

/** Fixed SAGA circular mean request with a bounded radius. */
export type Args = InferArgs<typeof parameters>

const grid = { type: 'object', additionalProperties: false, required: true, properties: {
  crs: { ...text, const: crs }, west: num, south: num, east: num, north: num, rows: integer, cols: integer,
  cellSize: num,
} } as const
const legacyOutput = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true },
  tool: { ...text, const: tool }, algorithmId: { ...text, const: algorithmId },
  nodataPolicy: { ...text, const: nodataPolicy }, radiusCells: integer,
  sessionId: text, callId: text, grid, validCells: integer, sourceValidCells: integer,
  output: text, receipt: text, outputSha256: text, receiptSha256: text,
  valueUnit: { ...text, enum: ['m', 'UNKNOWN'] }, noData: { ...num, const: noData },
  qc: { ...text, const: 'PASS' }, scientificValidation: { ...text, const: 'UNVERIFIED' },
} } as const satisfies ValueSchemaSpec

/** Receipt schema with snapshot identity on explicit recipe calls. */
export const output = { ...legacyOutput, properties: {
  ...legacyOutput.properties, algorithmId: text, ...recipeReceiptFields,
  nodataPolicy: { ...text, enum: [nodataPolicy, 'ENGINE_NATIVE'] },
} } as const

const messages = {
  ASSET_SNAPSHOT_DRIFT: 'Select the exact immutable recipe snapshot.',
  INVALID_PARAMETERS: 'Use only parameters and values declared for this recipe.',
  CAPABILITY_NOT_APPROVED: 'Select a supported recipe for this engine.',
  INVALID_ARGUMENT: 'Use the approved circular mean, radius 1 to 5, strict NoData policy and a new output directory.',
  PATH_DENIED: 'Use an approved raster and runs directory in the writable Session workspace.',
  INPUT_CHANGED: 'Check the raster against its registered SHA-256.',
  FORMAT_UNSUPPORTED: 'Use one Float32 GeoTIFF band on a north-up square EPSG:26918 grid with finite data.',
  OUTPUT_EXISTS: 'Choose an unused output directory.',
  BACKEND_UNAVAILABLE: 'Check the approved SAGA CLI, API, filter module and GDAL runtime. saga:v7 lacks ta_morphometry. For slope or aspect, check GRASS r.slope.aspect or GDAL DEMProcessing availability.',
  BUDGET_EXCEEDED: 'Reduce the input raster within the deployed byte or cell limit.',
  PROCESS_FAILED: 'The isolated SAGA filter failed.',
  OUTPUT_QC_FAILED: 'The filtered raster failed grid, value or file readback.',
  TIMEOUT: 'The SAGA filter exceeded its deadline.',
  CANCELLED: 'The SAGA filter was cancelled before publication.',
  RECOVERY_REQUIRED: 'Check process and publication state before retrying.',
  BUSY: 'Wait for the active SAGA filter to finish.',
} as const

/** Stable model-visible errors exchanged with the worker and native tool registry. */
export type Code = keyof typeof messages

/** @param code - stable failure code. @returns Never, this always throws. */
export function fail(code: Code): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

/** @param error - a caught failure. @returns Whether the error may be shown to the caller. */
export function isRecipeError(error: unknown): error is Error & { code: Code } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)
}

/** @param value - exact bytes or UTF-8 text. @returns Lowercase SHA-256. */
export function digest(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export const schemaHash = digest(JSON.stringify({ parameters: legacyParameters, output: legacyOutput }))
export const hashSyntax = /^[0-9a-f]{64}$/u
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'), assetSnapshotDigest: z.string().regex(hashSyntax), recipeAlgorithm: z.string(), hash: z.string().regex(hashSyntax), size: z.number().int().positive(),
    sourceValidCells: z.number().int().positive(), validCells: z.number().int().nonnegative(),
    valueUnit: z.enum(['m', 'UNKNOWN']), sourceNoData: z.number().nullable(), gdal: z.literal('3.11.5'),
    grid: z.strictObject({ crs: z.literal(crs), west: z.number(), south: z.number(), east: z.number(),
      north: z.number(), rows: z.number().int().positive(), cols: z.number().int().positive(), cellSize: z.number().positive() }),
  }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'FORMAT_UNSUPPORTED', 'BUDGET_EXCEEDED', 'PROCESS_FAILED', 'OUTPUT_QC_FAILED', 'BACKEND_UNAVAILABLE',
    'ASSET_SNAPSHOT_DRIFT', 'INVALID_PARAMETERS', 'INVALID_ARGUMENT', 'CAPABILITY_NOT_APPROVED',
  ]) }),
])
