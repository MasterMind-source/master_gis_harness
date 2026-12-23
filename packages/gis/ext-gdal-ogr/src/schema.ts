/** Closed provider request and receipt schemas. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import { recipeAlgorithms, recipeFields, recipeReceiptFields } from './recipes.ts'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const algorithm = { ...text, enum: recipeAlgorithms } as const
export const providerTool = 'gis_ext_gdal_ogr.run'
export const parameters = {
  algorithm_id: { ...algorithm, description: 'One fixed provider algorithm.' },
  input: { ...text, description: 'Workspace-relative local input path.' },
  layer: { type: 'string', description: 'Exact vector layer name, required for ogr.translate.vector.' },
  output: { type: 'string', description: 'New workspace-relative destination, required for write algorithms.' },
  target_crs: { type: 'string', description: 'Explicit EPSG target for gdal.warp.raster.' },
  resampling: { type: 'string', enum: ['near', 'bilinear', 'cubic'], description: 'Warp resampling method.' },
  format: { type: 'string', enum: ['GTiff', 'GPKG'], description: 'Fixed output format for writes. Omit format and output for gdal.info.raster.' },
  ...recipeFields,
  cutline: { type: 'string', description: 'Local GeoPackage mask for gdal.cutline.raster.' },
  cutlineLayer: { type: 'string', description: 'Exact polygon layer in the cutline GeoPackage.' },
  bands: { type: 'array', items: { type: 'integer' }, description: 'Optional 1-based raster band list.' },
} as const
const file = { path: text, sha256: text, sizeBytes: integer, detectedFormat: text } as const
const outputFile = { path: text, sha256: text, sizeBytes: integer, detectedFormat: text } as const
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: providerTool }, algorithm_id: algorithm,
  provider: { ...item, properties: { name: text, version: text, mode: { ...text, const: 'python-bindings' } } },
  ...recipeReceiptFields, recipeSha256: { type: 'string' },
  parametersHash: text, input: { ...item, properties: file }, outputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: outputFile }, required: true },
  info: { ...item, properties: {
    width: { type: 'integer' }, height: { type: 'integer' }, bandCount: { type: 'integer' }, driver: { type: 'string' }, crs: { type: 'string' }, outputCrs: { type: 'string' },
    layer: { type: 'string' }, featureCount: { type: 'integer' },
  } },
  qc: { ...item, properties: { status: { ...text, const: 'PASS' }, checks: { type: 'array', items: { type: 'string' }, required: true }, warnings: { type: 'array', items: { type: 'string' }, required: true } } },
  durationMs: integer,
  provenance: { ...item, properties: { sessionId: text, callId: text, algorithmSchemaVersion: { ...text, const: '1' }, engineeringValidation: { ...text, const: 'SCOPED_EVIDENCE' }, scientificValidation: { ...text, const: 'UNVERIFIED' } } },
} } as const
export type Request = InferArgs<typeof parameters>
export type Receipt = InferValue<typeof outputSpec>
export interface CallIdentity { sessionId: string; callId: string }
export const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)

export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const fail = (): never => { throw Object.assign(new Error('CONTRACT: Invalid GDAL/OGR provider receipt'), { code: 'CONTRACT' }) }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const result = value as Receipt
  if (result.algorithm_id !== request.algorithm_id || result.provenance.sessionId !== identity.sessionId
    || result.provenance.callId !== identity.callId
    || result.input.path !== request.input || result.input.sizeBytes <= 0 || result.input.sizeBytes > config.maxFileBytes
    || result.outputs.length > 1 || result.outputs.some(file => file.sizeBytes <= 0 || file.sizeBytes > config.maxOutputBytes)) fail()
  if (request.algorithm_id === 'gdal.info.raster' && result.outputs.length !== 0) fail()
  if (request.algorithm_id !== 'gdal.info.raster' && result.outputs.length !== 1 || request.algorithm_id === 'gdal.info.raster' && result.outputs.length !== 0) fail()
  return result
}
