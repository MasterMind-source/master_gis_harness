/** Native terrain surface measurement request and verified worker receipt. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: true, required: true } as const
const optionalItem = { type: 'object', additionalProperties: true } as const
const warnings = { type: 'array', items: { type: 'string', required: true }, required: true } as const

export const surfaceModelTool = 'terrain.surface_model'
export const operations = ['interpolate', 'volume_to_plane', 'profile', 'compare_surfaces'] as const
export const parameters = {
  operation: { ...text, enum: [...operations] },
  observations: { type: 'string', description: 'Workspace-relative point dataset for interpolate.' },
  elevation_field: { type: 'string' },
  dem: { type: 'string', description: 'Workspace-relative single-band DEM GeoTIFF.' },
  surface_a: { type: 'string', description: 'Workspace-relative first surface GeoTIFF.' },
  surface_b: { type: 'string', description: 'Workspace-relative second surface GeoTIFF.' },
  profile_line: { type: 'string', description: 'Workspace-relative line GeoJSON or GPKG.' },
  output: { ...text, description: 'New workspace-relative output path.' },
  algorithm: { type: 'string', enum: ['gdal_linear', 'gdal_nearest', 'gdal_invdist', 'grass_idw'] },
  resolution_m: { type: 'number', exclusiveMinimum: 0 },
  bounds_m: { type: 'array', items: { type: 'number', required: true } },
  baseline_z_m: { type: 'number' },
  interval_m: { type: 'number', exclusiveMinimum: 0 },
  nodata_policy: { type: 'string', enum: ['common_valid_only', 'reject_any_nodata'] },
  area_unit: { type: 'string', enum: ['square_metre'] },
  backend: { type: 'string', enum: ['gdal_raster_api', 'gdal_grid', 'grass_r_volume', 'grass_r_profile'] },
} as const

export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: surfaceModelTool }, sessionId: text, callId: text,
  operation: { ...text, enum: [...operations] },
  plugin: { ...text, const: 'gis-terrain-surface-model' }, pluginVersion: { ...text, const: '1.0.0' },
  scientific_validation: { ...text, const: 'UNVERIFIED' }, warnings,
  backend: item, source: item, sources: optionalItem, output: item, grid: optionalItem,
  result: optionalItem,
  qc: { ...item, properties: { status: { ...text, const: 'PASSED' }, readbackPassed: yes } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const

export type Request = { tool: typeof surfaceModelTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }
const receiptSchema = valueSchemaSpecToJsonSchema(outputSchema)

export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Validate a bounded worker receipt before exposing it through the native Tool. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const invalid = (): never => { throw failure('CONTRACT', 'Invalid terrain surface model receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as Receipt
  const output = receipt.output as { path?: unknown; sha256?: unknown; sizeBytes?: unknown; mediaType?: unknown }
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.operation !== request.args.operation || receipt.backend?.gdalVersion !== config.gdalVersion
    || typeof output.path !== 'string' || output.path !== request.args.output
    || typeof output.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(output.sha256)
    || typeof output.sizeBytes !== 'number' || !Number.isSafeInteger(output.sizeBytes)
    || output.sizeBytes <= 0 || output.sizeBytes > config.maxOutputBytes) invalid()
  const source = receipt.source as { sha256?: unknown; sizeBytes?: unknown }
  if (typeof source.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(source.sha256)
    || typeof source.sizeBytes !== 'number' || !Number.isSafeInteger(source.sizeBytes)
    || source.sizeBytes <= 0 || source.sizeBytes > config.maxFileBytes) invalid()
  if (receipt.operation === 'compare_surfaces' && output.mediaType !== 'image/tiff') invalid()
  if (receipt.operation !== 'compare_surfaces' && output.mediaType !== 'application/json' && receipt.operation !== 'interpolate') invalid()
  if (receipt.qc?.status !== 'PASSED' || receipt.execution?.state !== 'completed') invalid()
  return receipt
}
