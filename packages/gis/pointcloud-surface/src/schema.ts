/** Contracts for the first point-cloud surface slice. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'
import { emitReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

export const surfaceTool = 'pointcloud.surface'
export const operations = ['dsm'] as const

/** DSM ports require an explicitly declared projected metre frame. */
export const workflowContract = {
  toolName: surfaceTool, contractVersion: '1',
  inputs: [{ name: 'input', dataType: 'pointcloud', crsPolicy: 'projected', unitPolicy: 'meter', crsFromParam: 'crs', required: true }],
  outputs: [{ name: 'output', dataType: 'raster', crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'input' }],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'pointcloud_3d', idempotent: false,
} as const

export const parameters = {
  operation: { type: 'string', enum: [...operations], required: true, description: 'The fixed DSM max-grid recipe.' },
  input: { type: 'string', required: true, description: 'Workspace-relative LAS or LAZ point cloud.' },
  output: { type: 'string', required: true, description: 'New workspace-relative GeoTIFF output.' },
  crs: { type: 'string', required: true, description: 'Declared projected metre CRS, for example EPSG:32650.' },
  bounds: { type: 'array', required: true, items: { type: 'number' }, description: '[xmin, ymin, xmax, ymax].' },
  resolution: { type: 'number', required: true, description: 'Output cell size in CRS units; must be positive.' },
  radius: { type: 'number', required: true, description: 'PDAL writers.gdal influence radius; must be positive.' },
} as const

const text = { type: 'string', required: true } as const
const hash = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const file = { type: 'object', additionalProperties: false, required: true, properties: {
  path: text, sha256: hash, sizeBytes: integer, pointCount: integer,
  bounds: { type: 'array', items: { type: 'number' }, required: true },
  crs: text,
  crsEvidence: { ...text, enum: ['EMBEDDED_MATCH', 'CALLER_DECLARED'] },
} } as const

export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true },
  tool: { ...text, const: surfaceTool },
  sessionId: text, callId: text,
  plugin: { ...text, const: 'gis-pointcloud-surface' },
  pluginVersion: { ...text, const: '0.1.0' },
  scientificValidation: { ...text, const: 'UNVERIFIED' },
  operation: { ...text, const: 'dsm' },
  input: file,
  output: { type: 'object', additionalProperties: false, required: true, properties: {
    path: text, sha256: hash, sizeBytes: integer, mediaType: { ...text, const: 'image/tiff' },
  } },
  grid: { type: 'object', additionalProperties: false, required: true, properties: {
    width: integer, height: integer, crs: text, resolution: { type: 'number', required: true },
    bounds: { type: 'array', items: { type: 'number' }, required: true },
    nodata: { type: 'number', required: true },
  } },
  qc: { type: 'object', additionalProperties: false, required: true, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: { type: 'boolean', const: true, required: true },
    validCells: integer, nodataCells: integer,
  } },
  backend: { type: 'object', additionalProperties: false, required: true, properties: {
    name: { ...text, const: 'PDAL' }, version: text, algorithm: { ...text, const: 'writers.gdal:max' },
  } },
  warnings: { type: 'array', required: true, items: { type: 'string' } },
  execution: { type: 'object', additionalProperties: false, required: true, properties: {
    state: { ...text, const: 'completed' }, exitCode: { type: 'integer', const: 0, required: true },
  } },
} } as const

export type RequestArgs = InferArgs<typeof parameters>
export type Request = { tool: typeof surfaceTool; args: RequestArgs }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

const receiptSchema = valueSchemaSpecToJsonSchema(outputSchema)

/** Validate and bind the worker receipt before returning it to ToolRuntime. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config) {
  if (validateJsonSchemaValue(receiptSchema, value, '').length) throw failure('CONTRACT', 'Invalid surface receipt; inspect the destination before retrying')
  const receipt = value as Receipt
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || !Object.is(receipt.operation, request.args.operation) || receipt.input.path !== request.args.input
    || receipt.output.path !== request.args.output || receipt.backend.version !== config.pdalVersion
    || receipt.input.crs !== request.args.crs || receipt.grid.crs !== request.args.crs
    || receipt.grid.resolution !== request.args.resolution
    || receipt.grid.bounds.length !== 4 || request.args.bounds.length !== 4
    || receipt.grid.bounds.some((n, i) => !Number.isFinite(n) || Math.abs(n - (request.args.bounds[i] ?? NaN)) > 1e-9)
    || receipt.input.bounds.length !== 4 || !receipt.input.bounds.every(Number.isFinite)
    || (receipt.input.bounds[0] ?? NaN) > (receipt.input.bounds[2] ?? NaN)
    || (receipt.input.bounds[1] ?? NaN) > (receipt.input.bounds[3] ?? NaN)
    || !Number.isSafeInteger(receipt.input.pointCount) || receipt.input.pointCount < 1
    || receipt.input.sizeBytes < 1 || receipt.input.sizeBytes > config.maxFileBytes
    || receipt.grid.width * receipt.grid.height > config.maxCells
    || !/^[a-f0-9]{64}$/.test(receipt.input.sha256) || !/^[a-f0-9]{64}$/.test(receipt.output.sha256)
    || !Object.is(receipt.qc.status, 'PASSED') || !Object.is(receipt.qc.readbackPassed, true)
    || !Object.is(receipt.execution.state, 'completed') || !Object.is(receipt.execution.exitCode, 0)) {
    throw failure('CONTRACT', 'Surface receipt conflicts with the invocation; inspect the destination before retrying')
  }
  if (receipt.output.sizeBytes <= 0 || receipt.output.sizeBytes > config.maxOutputBytes) throw failure('OUTPUT_LIMIT', 'Published output exceeds the configured byte limit')
  return emitReceiptV2(receipt)
}
