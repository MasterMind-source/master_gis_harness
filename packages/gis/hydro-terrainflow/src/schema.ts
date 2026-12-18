/** Native D8 request and the complete verified bundle receipt. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
const raster = { ...item, properties: { ...file, mediaType: { ...text, const: 'image/tiff' } } } as const
export const hydroTool = 'hydro.terrainflow'
export const parameters = {
  dem: { ...text, description: 'Workspace-relative single-band metre DEM GeoTIFF on a north-up, square-pixel projected metre grid.' },
  vertical_unit_to_metre: { type: 'number', required: true, const: 1, description: 'Declare that input elevations are already in metres.' },
  output_dir: { ...text, description: 'New ASCII directory name directly under the Session workspace.' },
} as const
export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: hydroTool }, sessionId: text, callId: text,
  plugin: { ...text, const: 'gis-hydro-terrainflow' }, pluginVersion: { ...text, const: '1.1.0' },
  source: { ...item, properties: file },
  output: { ...item, properties: { ...file, mediaType: { ...text, const: 'application/json' } } },
  artifacts: { ...item, properties: {
    filled: raster, conditioned: raster, direction: raster, accumulation: raster, boundaryFlags: raster,
  } },
  qc: { ...item, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: yes, validCells: integer,
    filledCells: integer, flatAdjustedCells: integer, outletCells: integer, potentiallyTruncatedCells: integer,
    edgeCells: integer, interiorCells: integer,
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = { tool: typeof hydroTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

const receiptSchema = valueSchemaSpecToJsonSchema(outputSchema)

/** @param code - stable error code. @param message - public diagnostic. @returns Native error. */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Check the worker's output before using it as an authenticated native receipt. */
export function parseReceipt(text: string, request: Request, identity: CallIdentity, config: Config): Receipt {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error('CONTRACT: Worker returned invalid JSON; inspect the destination before retrying', { cause: error })
  }
  if (value && typeof value === 'object' && 'success' in value && value.success === false) {
    const code = 'code' in value ? value.code : undefined
    const message = 'message' in value ? value.message : undefined
    if (typeof code !== 'string' || !/^[A-Z_]{1,40}$/.test(code) || typeof message !== 'string' || message.length > 256) {
      throw failure('CONTRACT', 'Worker returned an invalid refusal')
    }
    throw failure(code, message)
  }
  const invalid = (): never => {
    throw failure('CONTRACT', 'Invalid terrainflow receipt; inspect the destination before retrying')
  }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as Receipt
  const matches = (entry: Receipt['source'], path: string, budget: number) => entry.path === path
    && /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.sizeBytes)
    && entry.sizeBytes > 0 && entry.sizeBytes <= budget
  const root = request.args.output_dir
  const { filled, conditioned, direction, accumulation, boundaryFlags } = receipt.artifacts
  const { validCells, outletCells, filledCells, flatAdjustedCells, potentiallyTruncatedCells, edgeCells, interiorCells } = receipt.qc
  const bytes = [receipt.output, ...Object.values(receipt.artifacts)].reduce((sum, entry) => sum + entry.sizeBytes, 0)
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || !matches(receipt.source, request.args.dem, config.maxFileBytes) || bytes > config.maxOutputBytes
    || !matches(receipt.output, `${root}/manifest.json`, config.maxOutputBytes)
    || !matches(filled, `${root}/filled.tif`, config.maxOutputBytes)
    || !matches(conditioned, `${root}/conditioned.tif`, config.maxOutputBytes)
    || !matches(direction, `${root}/direction.tif`, config.maxOutputBytes)
    || !matches(accumulation, `${root}/accumulation.tif`, config.maxOutputBytes)
    || !matches(boundaryFlags, `${root}/boundary-flags.tif`, config.maxOutputBytes)
    || validCells < 1 || validCells > config.maxCells || outletCells < 1 || outletCells > potentiallyTruncatedCells
    || edgeCells + interiorCells !== potentiallyTruncatedCells
    || [filledCells, flatAdjustedCells, potentiallyTruncatedCells, edgeCells, interiorCells]
      .some(cells => cells < 0 || cells > validCells)) invalid()
  return receipt
}
