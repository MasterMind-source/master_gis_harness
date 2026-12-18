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
export const sampleTool = 'raster.sample_points'
const numbers = { type: 'array', items: { type: 'number' }, required: true } as const
const distribution = {
  ddof: { ...integer, enum: [0, 1], description: '0 for population, 1 for sample standard deviation.' },
  method: { ...text, const: 'linear' },
  quantiles: { ...numbers, description: '1–100 distinct probabilities in [0,1]. Median is always included separately.' },
  breaks: { ...numbers, description: '1–256 increasing finite class thresholds. Equality enters the upper bin. Includes both tails.' },
} as const
export const bandParameters = {
  input: raster, output, bands,
  mask: { type: 'string', description: 'Optional aligned single-band GeoTIFF of pixel centers. Only valid nonzero cells participate.' },
  distribution: { type: 'object', additionalProperties: false, properties: distribution,
    description: 'Request standard deviation, median, quantiles, histogram and class areas on a projected north-up metre grid.' },
} as const
export const sampleParameters = {
  raster, output, bands,
  table: { ...text, description: 'Workspace-relative .csv (comma) or .txt (tabs or whitespace). One physical line per point.' },
  encoding: { ...text, enum: ['UTF-8', 'GB18030'] },
  datasetRole: { ...text, description: 'Dataset role such as training or validation. IDs are unique within this role.' },
  tableEpsg: { ...integer, description: 'Geographic EPSG code for point coordinates in degrees, e.g. 4326.' },
  axisOrder: { ...text, const: 'lon_lat' },
  columns: { type: 'object', additionalProperties: false, required: true,
    description: 'Exact trimmed header names. Map latitude to Lat or Lan as written. Omit measured and measuredUnit together for unmeasured points.',
    properties: { id: text, longitude: text, latitude: text, measured: { type: 'string' } } },
  measuredUnit: { type: 'string', description: 'Unit of measured values, e.g. mg/L. Required with columns.measured.' },
} as const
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
  | { tool: typeof sampleTool; args: InferArgs<typeof sampleParameters> }
  | { tool: typeof bandTool; args: InferArgs<typeof bandParameters> }
  | { tool: typeof zonalTool; args: InferArgs<typeof zonalParameters> }

const optionalFile = { type: 'object', additionalProperties: false, properties: { path: text, sha256: text, sizeBytes: integer } } as const
const file = { ...optionalFile, required: true } as const
const fields = { band: integer, sum: number, mean: nullableNumber, min: nullableNumber, max: nullableNumber, status: { ...text, enum: ['OK', 'EMPTY'] } } as const
const bandRow = { type: 'object', additionalProperties: false, properties: { ...fields, totalCount: integer, validCount: integer, invalidCount: integer,
  distribution: { type: 'object', additionalProperties: false, properties: {
    ddof: distribution.ddof, method: distribution.method, stddev: nullableNumber, median: nullableNumber,
    probabilities: numbers, quantiles: { type: 'array', required: true, items: { oneOf: nullableNumber.oneOf } },
    breaks: numbers, histogram: { type: 'array', items: { type: 'integer' }, required: true },
    classAreas: numbers, pixelArea: number, validArea: number,
  } },
} } as const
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
  ...base, mask: optionalFile, tool: { ...text, const: bandTool }, zones: { type: 'null', required: true },
  results: { type: 'array', items: bandRow, required: true },
} } as const
export const zonalOutput = { type: 'object', additionalProperties: false, properties: {
  ...base, tool: { ...text, const: zonalTool }, zones: file,
  results: { type: 'array', items: zonalRow, required: true },
} } as const
export const sampleOutput = { type: 'object', additionalProperties: false, properties: {
  ...base, tool: { ...text, const: sampleTool }, table: file, schema: { ...text, const: 'raster-samples/1' },
  summary: { type: 'object', additionalProperties: false, required: true, properties: {
    rows: integer, duplicateRows: integer, parseFailures: integer, outOfBounds: integer,
    bands: { type: 'array', required: true, items: { type: 'object', additionalProperties: false,
      properties: { band: integer, ok: integer, noData: integer } } },
  } },
} } as const
export type BandReceipt = InferValue<typeof bandOutput>
export type ZonalReceipt = InferValue<typeof zonalOutput>
export type Receipt = BandReceipt | ZonalReceipt | InferValue<typeof sampleOutput>
export interface CallIdentity { sessionId: string; callId: string }
type Limits = { maxFileBytes: number; maxOutputBytes: number; maxZones: number; maxCells: number; maxComparisons: number }
const schemas = {
  [sampleTool]: valueSchemaSpecToJsonSchema(sampleOutput),
  [bandTool]: valueSchemaSpecToJsonSchema(bandOutput),
  [zonalTool]: valueSchemaSpecToJsonSchema(zonalOutput),
}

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
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId || !Object.is(receipt.success, true)
    || !fileMatches(receipt.output, request.args.output, limits.maxOutputBytes)) fail()
  if (receipt.tool === sampleTool) {
    if (request.tool !== sampleTool) return fail()
    const { rows, duplicateRows, parseFailures, outOfBounds, bands } = receipt.summary
    const sampled = rows - parseFailures - outOfBounds
    if (receipt.backend.name !== 'GDAL' || receipt.backend.geosVersion !== null
      || rows * bands.length > limits.maxComparisons
      || !fileMatches(receipt.table, request.args.table, limits.maxFileBytes)
      || !fileMatches(receipt.source, request.args.raster, limits.maxFileBytes)
      || !Number.isSafeInteger(rows) || rows <= 0 || !Number.isSafeInteger(duplicateRows)
      || duplicateRows < 0 || duplicateRows > rows || duplicateRows === 1
      || parseFailures < 0 || outOfBounds < 0 || sampled < 0 || bands.length !== request.args.bands.length
      || bands.some((item, i) => item.band !== request.args.bands[i] || item.ok < 0
        || item.noData < 0 || item.ok + item.noData !== sampled)) fail()
    return receipt
  }
  if (request.tool === bandTool && receipt.tool === bandTool) {
    if (request.args.mask === undefined ? receipt.mask !== undefined
      : !receipt.mask || !fileMatches(receipt.mask, request.args.mask, limits.maxFileBytes)) fail()
    if (receipt.backend.name !== 'GDAL' || receipt.backend.geosVersion !== null
      || !fileMatches(receipt.source, request.args.input, limits.maxFileBytes)
      || receipt.results.length !== request.args.bands.length) fail()
    for (const [i, row] of receipt.results.entries()) {
      const d = row.distribution
      const spec = request.args.distribution
      if (!!d !== !!spec) fail()
      if (d && spec) {
        const n = row.validCount
        if (d.ddof !== spec.ddof || d.pixelArea <= 0 || d.validArea !== n * d.pixelArea
          || (d.stddev === null ? n > d.ddof : n <= d.ddof || d.stddev < 0)
          || (d.median === null) !== !n || d.quantiles.some(q => (q === null) !== !n)
          || d.quantiles.length !== spec.quantiles.length || d.probabilities.length !== spec.quantiles.length
          || d.probabilities.some((p, j) => p !== spec.quantiles[j])
          || d.breaks.length !== spec.breaks.length || d.breaks.some((b, j) => b !== spec.breaks[j])
          || d.histogram.length !== d.breaks.length + 1 || d.classAreas.length !== d.histogram.length
          || d.histogram.some((c, j) => !count(c) || d.classAreas[j] !== c * d.pixelArea)
          || d.histogram.reduce((total, c) => total + c, 0) !== n) fail()
      }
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
