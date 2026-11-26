/** Native terrain visibility request and verified worker receipt. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const optionalText = { type: 'string' } as const
const modelPoint = { type: 'object', additionalProperties: false, required: true, properties: { x: number, y: number, height_m: { ...number, minimum: 0 }, ground_m: number } } as const
const optionalTarget = { oneOf: [modelPoint, { type: 'null' }] } as const
const warnings = { type: 'array', items: { type: 'string', required: true }, required: true } as const

export const visibilityTool = 'terrain.visibility'
export const parameters = {
  operation: { ...text, enum: ['viewshed', 'line_of_sight'] },
  dem: { ...text, description: 'Workspace-relative single-band DEM GeoTIFF in a projected metre CRS.' },
  observer: { ...item, properties: { x: number, y: number, height_m: { ...number, minimum: 0 } } },
  target: { type: 'object', additionalProperties: false, properties: { x: number, y: number, height_m: { ...number, minimum: 0 } } },
  output: { ...text, description: 'New workspace-relative .tif for viewshed or .json for line_of_sight.' },
  backend: { ...text, enum: ['gdal_viewshed'] },
  max_distance_m: { type: 'number', exclusiveMinimum: 0 },
  refraction_coefficient: { type: 'number', minimum: 0, maximum: 1 },
  earth_curvature: { ...optionalText, enum: ['disabled', 'backend_model'] },
} as const

export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: visibilityTool }, sessionId: text, callId: text,
  operation: { ...text, enum: ['viewshed', 'line_of_sight'] },
  plugin: { ...text, const: 'gis-terrain-visibility' }, pluginVersion: { ...text, const: '1.0.0' },
  scientific_validation: { ...text, const: 'UNVERIFIED' }, warnings,
  backend: { ...item, properties: { name: { ...text, const: 'GDAL' }, gdalVersion: text, algorithm: { ...text, const: 'ViewshedGenerate' } } },
  source: { ...item, properties: { path: text, sha256: text, sizeBytes: integer } },
  output: { ...item, properties: { path: text, sha256: text, sizeBytes: integer, mediaType: text } },
  grid: { ...item, properties: { width: integer, height: integer, crs: text, pixelSizeMetre: number, geotransform: { type: 'array', items: { type: 'number' }, required: true } } },
  model: { ...item, properties: { observer: modelPoint, target: optionalTarget, refractionCoefficient: number, earthCurvature: text } },
  domain: { ...item, properties: { visibleCells: integer, blockedCells: integer, unknownCells: integer } },
  result: { ...item, properties: { status: { ...text, enum: ['visible', 'blocked', 'indeterminate'] }, samples: integer } },
  qc: { ...item, properties: { status: { ...text, const: 'PASSED' }, readbackPassed: yes, gridUnchanged: yes } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const

export type Request = { tool: typeof visibilityTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

const receiptSchema = valueSchemaSpecToJsonSchema(outputSchema)

/** @param code - stable error code. @param message - public diagnostic. @returns Native error. */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Verify the bounded worker receipt against the request, host configuration and identities. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const invalid = (): never => { throw failure('CONTRACT', 'Invalid terrain visibility receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as Receipt
  const source = receipt.source
  const output = receipt.output
  const grid = receipt.grid
  const transform = grid.geotransform
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.operation !== request.args.operation || receipt.backend.gdalVersion !== config.gdalVersion
    || !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes <= 0
    || source.path !== request.args.dem || source.sizeBytes > config.maxFileBytes
    || !/^[a-f0-9]{64}$/.test(output.sha256) || !Number.isSafeInteger(output.sizeBytes) || output.sizeBytes <= 0
    || output.path !== request.args.output || output.sizeBytes > config.maxOutputBytes
    || grid.width < 3 || grid.height < 3 || grid.width * grid.height > config.maxCells
    || !/^EPSG:[1-9][0-9]*$/.test(grid.crs) || transform.length !== 6
    || !transform.every(Number.isFinite) || !(grid.pixelSizeMetre > 0)
    || transform[1] !== grid.pixelSizeMetre || transform[5] !== -grid.pixelSizeMetre
    || transform[2] !== 0 || transform[4] !== 0) invalid()
  if (request.args.operation === 'viewshed') {
    if (output.mediaType !== 'image/tiff' || receipt.result !== undefined) invalid()
  } else if (output.mediaType !== 'application/json' || receipt.result?.status === undefined) invalid()
  return receipt
}
