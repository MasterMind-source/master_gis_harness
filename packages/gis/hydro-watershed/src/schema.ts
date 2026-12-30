/** Native watershed request and verified publication receipt. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { ...item, properties: { path: text, sha256: text, sizeBytes: integer } } as const
const artifact = { ...file, properties: { ...file.properties, mediaType: text } } as const

export const watershedTool = 'hydro.watershed'
export const parameters = {
  flow_bundle: { ...text, description: 'Workspace-relative manifest.json from a hydro-flow-bundle/1 directory.' },
  outlet: { ...item, properties: {
    x: number, y: number, crs: { ...text, description: 'Projected metre CRS, for example EPSG:32650.' },
  } },
  snap_max_distance_m: { ...number, description: 'Maximum Euclidean distance from the requested point to a valid pixel centre.' },
  output_dir: { ...text, description: 'Flow-bundle mode only. New ASCII directory directly under the workspace. Omit output_dir for DEM composite.' },
} as const

const snapped = { ...item, properties: {
  requestedX: number, requestedY: number, snappedX: number, snappedY: number,
  row: integer, column: integer, distanceM: number, maxDistanceM: number,
} } as const
const area = { ...item, properties: {
  basinCells: integer, pixelAreaM2: number, areaM2: number, polygonAreaM2: number,
} } as const
const qc = { ...item, properties: {
  status: { ...text, const: 'PASSED' }, readbackPassed: yes, gridUnchanged: yes,
  directionEncodingChecked: yes, basinCells: integer, boundaryTruncated: { type: 'boolean', required: true },
  networkEdges: integer,
} } as const
export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: watershedTool }, sessionId: text, callId: text,
  plugin: { ...text, const: 'gis-hydro-watershed' }, pluginVersion: { ...text, const: '1.1.0' },
  source: file, output: { ...artifact, properties: { ...artifact.properties, mediaType: { ...text, const: 'application/json' } } },
  artifacts: { ...item, properties: {
    basinMask: { ...artifact, properties: { ...artifact.properties, mediaType: { ...text, const: 'image/tiff' } } },
    geopackage: { ...artifact, properties: { ...artifact.properties, mediaType: { ...text, const: 'application/geopackage+sqlite3' } } },
    qc: { ...artifact, properties: { ...artifact.properties, mediaType: { ...text, const: 'application/json' } } },
    provenance: { ...artifact, properties: { ...artifact.properties, mediaType: { ...text, const: 'application/json' } } },
  } },
  snappedOutlet: snapped, area, qc,
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const

export type Request = { tool: typeof watershedTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

const receiptSchema = valueSchemaSpecToJsonSchema(outputSchema)

/** @param code - stable failure code. @param message - safe diagnostic. */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Validate worker output before it becomes a native receipt. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const invalid = (): never => { throw failure('CONTRACT', 'Invalid watershed receipt; inspect the destination before retrying') }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as Receipt
  const matches = (entry: Receipt['source'], path: string, budget: number) => entry.path === path
    && /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.sizeBytes)
    && entry.sizeBytes > 0 && entry.sizeBytes <= budget
  const root = request.args.output_dir
  const entries = receipt.artifacts
  const bytes = [receipt.output, ...Object.values(entries)].reduce((sum, entry) => sum + entry.sizeBytes, 0)
  const snapped = receipt.snappedOutlet
  const area = receipt.area
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || !matches(receipt.source, request.args.flow_bundle, config.maxFileBytes)
    || !matches(receipt.output, `${root}/manifest.json`, config.maxOutputBytes)
    || !matches(entries.basinMask, `${root}/basin-mask.tif`, config.maxOutputBytes)
    || !matches(entries.geopackage, `${root}/watershed.gpkg`, config.maxOutputBytes)
    || !matches(entries.qc, `${root}/qc.json`, config.maxOutputBytes)
    || !matches(entries.provenance, `${root}/provenance.json`, config.maxOutputBytes)
    || bytes > config.maxOutputBytes || snapped.row < 0 || snapped.column < 0
    || !Number.isSafeInteger(snapped.row) || !Number.isSafeInteger(snapped.column)
    || snapped.distanceM < 0 || snapped.maxDistanceM !== request.args.snap_max_distance_m
    || area.basinCells < 1 || area.basinCells > config.maxCells || area.areaM2 <= 0
    || area.polygonAreaM2 <= 0 || receipt.qc.basinCells !== area.basinCells
    || receipt.qc.networkEdges !== area.basinCells - 1) invalid()
  return receipt
}
