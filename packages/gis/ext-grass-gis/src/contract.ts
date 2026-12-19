import { recipeFields, recipeReceiptFields } from './recipes.ts'
import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const tool = 'gis_ext_grass_gis.run'
export const moduleId = 'r.neighbors'
export const recipe = 'focal_median_3x3_v1'
export const crs = 'EPSG:26918'
export const noData = -1e30
export const executables = {
  grass: '/usr/bin/grass',
  region: '/usr/lib64/grass84/bin/g.region',
  projection: '/usr/lib64/grass84/bin/g.proj',
  environment: '/usr/lib64/grass84/bin/g.gisenv',
  import: '/usr/lib64/grass84/bin/r.in.gdal',
  neighbors: '/usr/lib64/grass84/bin/r.neighbors',
  export: '/usr/lib64/grass84/bin/r.out.gdal',
} as const

const text = { type: 'string', required: true } as const
const num = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const region = { type: 'object', additionalProperties: false, required: true, properties: {
  crs: { ...text, const: crs }, west: num, south: num, east: num, north: num, rows: integer, cols: integer,
} } as const
const legacyParameters = {
  moduleId: { ...text, const: moduleId },
  input: { ...text, description: 'Approved session-relative Float32 GeoTIFF path.' },
  region,
  outputDir: { ...text, description: 'Unused directory name under the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

/** Legacy input fields with optional snapshot selection. */
export const parameters = { ...legacyParameters, ...recipeFields } as const

/** A request names the one enabled module and exactly matches the approved raster grid. */
export type Args = InferArgs<typeof parameters>

const legacyOutput = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true },
  tool: { ...text, const: tool }, moduleId: { ...text, const: moduleId }, recipe: { ...text, const: recipe },
  sessionId: text, callId: text, region, validCells: integer, sourceValidCells: integer,
  output: text, receipt: text, outputSha256: text, receiptSha256: text,
  valueUnit: { ...text, enum: ['m', 'UNKNOWN'] }, noData: { ...num, const: noData },
  qc: { ...text, const: 'PASS' }, scientificValidation: { ...text, const: 'UNVERIFIED' },
} } as const satisfies ValueSchemaSpec

/** Receipt schema with snapshot identity on explicit recipe calls. */
export const output = { ...legacyOutput, properties: {
  ...legacyOutput.properties, moduleId: text, ...recipeReceiptFields,
  recipe: text,
} } as const

const messages = {
  ASSET_SNAPSHOT_DRIFT: 'Select the exact immutable recipe snapshot.',
  INVALID_PARAMETERS: 'Use only parameters and values declared for this recipe.',
  CAPABILITY_NOT_APPROVED: 'Select a supported recipe for this engine.',
  INVALID_ARGUMENT: 'Use the registered r.neighbors recipe, source path and fresh report name.',
  PATH_DENIED: 'Use an approved raster and runs directory of the writable Session workspace.',
  INPUT_CHANGED: 'Check the raster against its registered SHA-256.',
  REGION_INVALID: 'Use the exact approved EPSG:26918 raster extent, row and column counts.',
  FORMAT_UNSUPPORTED: 'Use a single Float32 GeoTIFF band with a north-up square grid and standard NoData.',
  OUTPUT_EXISTS: 'Choose an unused output directory.',
  BACKEND_UNAVAILABLE: 'Install and register the approved GRASS, GDAL and Linux isolation tools.',
  BUDGET_EXCEEDED: 'Reduce the input raster within the deployed byte or cell limit.',
  PROCESS_FAILED: 'The isolated GRASS recipe failed.',
  OUTPUT_QC_FAILED: 'The filtered raster failed grid or value readback.',
  TIMEOUT: 'The recipe exceeded its deadline.',
  CANCELLED: 'The recipe was cancelled before publication.',
  RECOVERY_REQUIRED: 'Check process and publication state before retrying.',
  BUSY: 'Wait for the active GRASS recipe to finish.',
} as const
/** Stable user-visible codes shared by admission, execution and publication. */
export type Code = keyof typeof messages

/** @param code - stable failure code. @returns Never, this always throws. */
export function fail(code: Code): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

/** @param error - a caught failure. @returns Whether the error is safe to show to a caller. */
export function isRecipeError(error: unknown): error is Error & { code: Code } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)
}

/** @param value - exact bytes or UTF-8 text. @returns Lowercase SHA-256. */
export function digest(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

export const schemaHash = digest(JSON.stringify({ parameters: legacyParameters, output: legacyOutput, recipe }))
export const hashSyntax = /^[0-9a-f]{64}$/u
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'), assetSnapshotDigest: z.string().regex(hashSyntax), recipeAlgorithm: z.string(), hash: z.string().regex(hashSyntax), size: z.number().int().positive(),
    validCells: z.number().int().nonnegative(), sourceValidCells: z.number().int().nonnegative(),
    valueUnit: z.enum(['m', 'UNKNOWN']), sourceNoData: z.number().nullable(), gdal: z.literal('3.11.5'),
    resolution: z.number().positive(),
  }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'REGION_INVALID', 'FORMAT_UNSUPPORTED', 'BUDGET_EXCEEDED', 'PROCESS_FAILED', 'OUTPUT_QC_FAILED', 'BACKEND_UNAVAILABLE',
    'ASSET_SNAPSHOT_DRIFT', 'INVALID_PARAMETERS', 'INVALID_ARGUMENT', 'CAPABILITY_NOT_APPROVED',
  ]) }),
])
