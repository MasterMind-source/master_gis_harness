/** Native tool parameters, result fields, and worker receipt validation. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const nullableNumber = { oneOf: [{ type: 'number' }, { type: 'null' }], required: true } as const
const bands = { type: 'array', items: { type: 'integer' }, required: true, description: 'One to 32 unique, one-based band numbers.' } as const
const output = { ...text, description: 'New ASCII workspace-relative .json file in an existing directory.' }
const raster = { ...text, description: 'Workspace-relative, self-contained scalar GeoTIFF.' }
export const bandTool = 'raster.band_statistics'
export const zonalTool = 'raster.zonal_statistics'
export const bandParameters = { input: raster, output, bands } as const
export const zonalParameters = {
  raster: { ...raster, description: 'Workspace-relative north-up GeoTIFF in a projected metre CRS.' },
  zones: { ...text, description: 'Workspace-relative GeoPackage with valid 2D polygons or multipolygons in the raster CRS.' },
  zoneLayer: { ...text, description: 'Literal polygon layer name.' },
  zoneIdField: { ...text, description: 'Literal field name with unique nonblank text or integer IDs.' },
  bands, output,
  statistics: { type: 'array', required: true, items: { type: 'string', enum: ['count', 'valid_area', 'sum', 'mean', 'min', 'max'] }, description: 'Select unique supported statistics. Returns the fixed set of result fields.' },
  weighting: { ...text, const: 'COVERAGE_FRACTION' },
  boundaryRule: { ...text, const: 'EXACT_COVERAGE' },
  nodataPolicy: { ...text, const: 'EXCLUDE_DECLARED_NODATA_AND_MASK' },
} as const
export type Request =
  | { tool: typeof bandTool; args: InferArgs<typeof bandParameters> }
  | { tool: typeof zonalTool; args: InferArgs<typeof zonalParameters> }

const file = { type: 'object', additionalProperties: false, properties: { path: text, sha256: text, sizeBytes: integer }, required: true } as const
const fields = { band: integer, sum: number, mean: nullableNumber, min: nullableNumber, max: nullableNumber, status: { ...text, enum: ['OK', 'EMPTY'] } } as const
const bandRow = { type: 'object', additionalProperties: false, properties: { ...fields, totalCount: integer, validCount: integer, invalidCount: integer } } as const
const zonalRow = { type: 'object', additionalProperties: false, properties: { ...fields, zoneId: text, count: integer, weightedCount: number, validArea: number } } as const
const base = {
  success: { type: 'boolean', const: true, required: true }, sessionId: text, callId: text,
  plugin: { ...text, const: 'gis-raster-statistics' }, pluginVersion: { ...text, const: '1.0.0' },
  scienceStatus: { ...text, const: 'EXPLORATORY_ONLY' },
  backend: { type: 'object', additionalProperties: false, required: true, properties: {
    name: { ...text, enum: ['GDAL', 'GDAL/OGR GEOS'] },
    gdalVersion: text, projVersion: text, geosVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  } },
  source: file, output: file,
} as const
export const bandOutput = { type: 'object', additionalProperties: false, properties: {
  ...base, tool: { ...text, const: bandTool }, zones: { type: 'null', required: true },
  results: { type: 'array', items: bandRow, required: true },
} } as const
export const zonalOutput = { type: 'object', additionalProperties: false, properties: {
  ...base, tool: { ...text, const: zonalTool }, zones: file,
  results: { type: 'array', items: zonalRow, required: true },
} } as const
export type BandReceipt = InferValue<typeof bandOutput>
export type ZonalReceipt = InferValue<typeof zonalOutput>
export type Receipt = BandReceipt | ZonalReceipt
export interface CallIdentity { sessionId: string; callId: string }
type Limits = { maxFileBytes: number; maxOutputBytes: number; maxZones: number; maxCells: number }
const schemas = { [bandTool]: valueSchemaSpecToJsonSchema(bandOutput), [zonalTool]: valueSchemaSpecToJsonSchema(zonalOutput) }

/** @param code - machine-readable failure. @param message - safe next-step diagnostic. @returns Native tool error. */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/**
 * @param value - untrusted JSON from the worker.
 * @param request - exact native request used to produce the artifact.
 * @param identity - authenticated Session and tool-call identity.
 * @param limits - configured receipt and processing bounds.
 * @returns Checked receipt with identities and numeric row invariants verified.
 */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, limits: Limits): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid worker receipt; inspect the requested destination before retrying') }
  if (validateJsonSchemaValue(schemas[request.tool], value, '').length) fail()
  const receipt = value as Receipt
  const fileMatches = (file: Receipt['output'], path: string, limit: number) =>
    file.path === path && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.sizeBytes)
      && file.sizeBytes > 0 && file.sizeBytes <= limit
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= limits.maxCells
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId || receipt.success !== true
    || !fileMatches(receipt.output, request.args.output, limits.maxOutputBytes)) fail()
  if (request.tool === bandTool && receipt.tool === bandTool) {
    if (receipt.backend.name !== 'GDAL' || receipt.backend.geosVersion !== null
      || !fileMatches(receipt.source, request.args.input, limits.maxFileBytes)
      || receipt.results.length !== request.args.bands.length) fail()
    for (const [i, row] of receipt.results.entries()) {
      if (row.band !== request.args.bands[i] || !count(row.totalCount) || row.totalCount === 0
        || !count(row.validCount) || !count(row.invalidCount) || row.totalCount !== row.validCount + row.invalidCount
        || row.totalCount * receipt.results.length > limits.maxCells) fail()
    }
  } else if (request.tool === zonalTool && receipt.tool === zonalTool) {
    const n = request.args.bands.length
    if (!n || receipt.results.length % n || receipt.results.length / n > limits.maxZones
      || receipt.backend.name !== 'GDAL/OGR GEOS' || !receipt.backend.geosVersion
      || !fileMatches(receipt.source, request.args.raster, limits.maxFileBytes)
      || !fileMatches(receipt.zones, request.args.zones, limits.maxFileBytes)) fail()
    const seen = new Set<string>()
    for (const [i, row] of receipt.results.entries()) {
      const bandIndex = i % n
      if (!bandIndex) {
        if (seen.has(row.zoneId) || !row.zoneId.trim() || Buffer.byteLength(row.zoneId) > 512) fail()
        seen.add(row.zoneId)
      }
      if (row.zoneId !== receipt.results[i - bandIndex]?.zoneId || row.band !== request.args.bands[bandIndex]
        || !count(row.count) || row.weightedCount < 0 || row.weightedCount > row.count || row.validArea < 0
        || (row.weightedCount === 0) !== (row.count === 0) || (row.validArea === 0) !== (row.count === 0)) fail()
    }
  } else fail()
  for (const row of receipt.results) {
    const empty = ('count' in row ? row.count : row.validCount) === 0
    if ((row.status === 'EMPTY') !== empty || (empty
      ? row.sum !== 0 || row.mean !== null || row.min !== null || row.max !== null
      : row.mean === null || row.min === null || row.max === null || row.min > row.max)) fail()
  }
  return receipt
}
