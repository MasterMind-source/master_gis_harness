/** Parameters and validated receipt for the first fixed map-production slice. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const arrayInteger = { type: 'integer' } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
export const productionTool = 'map.produce'
export const productionParameters = {
  raster: { ...text, description: 'Workspace-relative single-band GeoTIFF to render.' },
  overlay: { type: 'string', description: 'Optional workspace-relative GeoPackage overlay.' },
  overlayLayer: { type: 'string', description: 'Required when overlay is supplied.' },
  style: { ...text, description: 'Workspace-relative schemaVersion 1 visual class JSON.' },
  title: { ...text, description: 'Printable ASCII map title.' },
  output: { ...text, description: 'New ASCII .png filename directly inside the Session workspace.' },
} as const
export const productionOutput = { type: 'object', additionalProperties: false, properties: {
  success: yes,
  tool: { ...text, const: productionTool },
  sessionId: text,
  callId: text,
  backend: { ...item, properties: { name: { ...text, const: 'PyQGIS' }, version: text } },
  inputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: file }, required: true },
  output: { ...item, properties: { ...file, mediaType: { ...text, const: 'image/png' } } },
  qc: { ...item, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: yes, sourceMatch: yes,
    rasterDimensions: { type: 'array', items: arrayInteger, required: true },
  } },
  map: { ...item, properties: {
    crs: text, width: { ...integer, const: 1260 }, height: { ...integer, const: 840 },
    title: text, legendTitle: text, legend: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { label: text, color: text } }, required: true },
    overlay: { type: 'boolean', required: true },
    scale: { ...item, properties: { unit: { ...text, enum: ['m', 'km'] }, unitsPerSegment: { type: 'number', required: true }, segments: { ...integer, const: 2 } } },
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = InferArgs<typeof productionParameters>
export type Receipt = InferValue<typeof productionOutput>
export interface CallIdentity { sessionId: string; callId: string }

const outputSchema = valueSchemaSpecToJsonSchema(productionOutput)

export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid map-production receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  const fileMatches = (entry: Receipt['inputs'][number] | undefined, path: string, limit: number) =>
    entry && entry.path === path && /^[a-f0-9]{64}$/.test(entry.sha256)
      && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= limit
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.backend.version !== config.qgisVersion || !fileMatches(receipt.output, request.output, config.maxOutputBytes)
    || receipt.inputs.length !== (request.overlay === undefined ? 2 : 3)
    || !fileMatches(receipt.inputs[0], request.raster, config.maxFileBytes)
    || !fileMatches(receipt.inputs[1], request.style, config.maxFileBytes)
    || (request.overlay !== undefined && !fileMatches(receipt.inputs[2], request.overlay, config.maxFileBytes))
    || new Set(receipt.inputs.map(input => input.path)).size !== receipt.inputs.length
    || receipt.map.title !== request.title || !/^EPSG:[1-9][0-9]*$/.test(receipt.map.crs)
    || receipt.map.overlay !== (request.overlay !== undefined)
    || receipt.map.legend.length < 2 || receipt.map.legend.length > 6
    || !receipt.map.legend.every(row => row.label && /^#[a-f0-9]{6}$/.test(row.color))
    || !Number.isFinite(receipt.map.scale.unitsPerSegment) || receipt.map.scale.unitsPerSegment <= 0
    || receipt.qc.rasterDimensions.length !== 2 || receipt.qc.rasterDimensions.some(value => value < 1)) fail()
  return receipt
}
