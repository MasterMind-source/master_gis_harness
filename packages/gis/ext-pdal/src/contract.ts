import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { RecipeSelection } from './recipes.ts'
import { createHash } from 'node:crypto'

export const toolName = 'gis_ext_pdal.run'
export const recipeId = 'las_xyz_stats_v1'
export const axes = ['X', 'Y', 'Z'] as const
export const pipeline = { pipeline: [
  { type: 'readers.las', filename: '/input/source.las', nosrs: true, threads: 1 },
  { type: 'filters.stats', dimensions: 'X,Y,Z' },
  { type: 'writers.null' },
] }

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
export const parameters = {
  recipeId: { ...text, const: recipeId },
  input: { ...text, description: 'Approved workspace-relative .las path for this Session.' },
  output: { ...text, description: 'Unused report directory name under the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

/** Request for a single approved LAS file and a fresh report directory. */
type LegacyArgs = InferArgs<typeof parameters>
export type Args = Omit<LegacyArgs, 'recipeId'> & { recipeId: string } & RecipeSelection

const stat = {
  type: 'object', additionalProperties: false, required: true,
  properties: { count: integer, min: number, max: number, mean: number },
} as const
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    success: { type: 'boolean', const: true, required: true },
    tool: { ...text, const: toolName }, recipeId: { ...text, const: recipeId },
    sessionId: text, callId: text, pointCount: integer,
    crs: { ...text, const: 'EPSG:26918' }, horizontalUnit: { ...text, const: 'm' },
    verticalUnit: { ...text, enum: ['m', 'UNKNOWN'] },
    statistics: { type: 'object', additionalProperties: false, required: true, properties: { X: stat, Y: stat, Z: stat } },
    receipt: text, receiptSha256: text,
    qc: { ...text, const: 'PASS' }, scientificValidation: { ...text, const: 'UNVERIFIED' },
  },
} as const satisfies ValueSchemaSpec

/** @param data - exact bytes or UTF-8 text. @returns SHA-256 in lowercase hexadecimal. */
export function digest(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export const schemaHash = digest(JSON.stringify({ parameters, output, pipeline }))
const messages = {
  ASSET_SNAPSHOT_DRIFT: 'Choose an available immutable recipe snapshot.',
  CAPABILITY_NOT_APPROVED: 'Choose a declared PDAL recipe.',
  INVALID_PARAMETERS: 'Use bounded parameters declared by the PDAL recipe.',
  INVALID_ARGUMENT: 'Use the approved LAS statistics recipe, an approved input and an unused report name.',
  PATH_DENIED: 'Use an approved source path and the runs directory of the current writable Session.',
  OUTPUT_EXISTS: 'Choose an unused report directory name.',
  INPUT_CHANGED: 'Check the source against the registered SHA-256.',
  FORMAT_UNSUPPORTED: 'Use uncompressed LAS 1.2 point format 0 or 1 with the approved record layout.',
  CRS_REQUIRED: 'Use the approved metre-based EPSG:26918 GeoTIFF key profile.',
  BACKEND_UNAVAILABLE: 'Install and register the approved PDAL and sandbox runtime.',
  BUDGET_EXCEEDED: 'Reduce the LAS size or point count to the deployed limits.',
  PROCESS_FAILED: 'The isolated PDAL recipe failed.',
  OUTPUT_QC_FAILED: 'PDAL statistics did not pass complete LAS readback.',
  TIMEOUT: 'The PDAL recipe exceeded its deadline.',
  CANCELLED: 'The PDAL recipe was cancelled before publication.',
  RECOVERY_REQUIRED: 'Check process and publication state before retrying.',
  BUSY: 'Wait for the active PDAL recipe to finish.',
} as const

/** @param code - stable, model-visible rejection code. @returns Never, this always throws. */
export function fail(code: keyof typeof messages): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

/** @param error - a caught failure. @returns Whether it is safe to expose to the model. */
export function isRecipeError(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)
}
