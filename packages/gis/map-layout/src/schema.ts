/** Parameters and validated producer receipt for the layout tool. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
export const layoutTool = 'map.export_layout'
export const layoutParameters = {
  zones: { ...text, description: 'Workspace-relative GeoPackage used to calculate the report.' },
  statistics: { ...text, description: 'Workspace-relative raster.zonal_statistics JSON containing means.' },
  style: { type: 'string', description: 'Optional Session-relative local JSON style; omitted uses the fixed baseline.' },
  zoneLayer: { ...text, description: 'Exact polygon layer name from the report.' },
  zoneIdField: { ...text, description: 'Exact field of unique zone IDs from the report.' },
  band: { ...integer, description: 'A one-based band number present in the report.' },
  output: { ...text, description: 'New ASCII .png filename directly inside the Session workspace.' },
} as const
export const layoutOutput = { type: 'object', additionalProperties: false, properties: {
  success: yes,
  tool: { ...text, const: layoutTool },
  sessionId: text,
  callId: text,
  backend: { ...item, properties: { name: { ...text, const: 'PyQGIS' }, version: text } },
  inputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: file }, required: true },
  output: { ...item, properties: { ...file, mediaType: { ...text, const: 'image/png' } } },
  qc: { ...item, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: yes, sourceMatch: yes, zoneCount: integer,
  } },
  layout: { ...item, properties: {
    crs: text,
    width: { ...integer, const: 1260 },
    height: { ...integer, const: 840 },
    title: text,
    legendTitle: text,
    band: integer,
    legend: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { label: text, color: text } }, required: true },
    scale: { ...item, properties: {
      unit: { ...text, enum: ['m', 'km'] },
      unitsPerSegment: { type: 'number', required: true }, segments: { ...integer, const: 2 },
    } },
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = InferArgs<typeof layoutParameters>
export type Receipt = InferValue<typeof layoutOutput>
export interface CallIdentity { sessionId: string; callId: string }

const outputSchema = valueSchemaSpecToJsonSchema(layoutOutput)

/** @param code - stable tool diagnostic. @param message - public diagnostic. @returns Native error. */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Verify the worker output before accepting it as a recorded artifact. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid layout receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  const fileMatches = (entry: Receipt['inputs'][number] | undefined, path: string, byteLimit: number) =>
    entry && entry.path === path && /^[a-f0-9]{64}$/.test(entry.sha256)
      && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= byteLimit
  const layout = receipt.layout
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.backend.version !== config.qgisVersion || receipt.qc.zoneCount < 1 || receipt.qc.zoneCount > config.maxZones
    || !fileMatches(receipt.output, request.output, config.maxOutputBytes)
    || receipt.inputs.length !== (request.style !== undefined ? 3 : 2)
    || !fileMatches(receipt.inputs[0], request.zones, config.maxFileBytes)
    || !fileMatches(receipt.inputs[1], request.statistics, config.maxFileBytes)
    || (request.style !== undefined && !fileMatches(receipt.inputs[2], request.style, config.maxFileBytes))
    || new Set(receipt.inputs.map(input => input.path)).size !== receipt.inputs.length
    || layout.band !== request.band || !/^EPSG:[1-9][0-9]*$/.test(layout.crs)
    || layout.legend.length < 3 || layout.legend.length > 5 || !layout.legend.every(row => row.label && /^#[a-f0-9]{6}$/.test(row.color))
    || !Number.isFinite(layout.scale.unitsPerSegment) || layout.scale.unitsPerSegment <= 0) fail()
  return receipt
}
