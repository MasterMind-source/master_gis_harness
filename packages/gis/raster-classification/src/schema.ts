/** Strict native request and worker receipt schemas for bounded classification. @module */
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'
const text = { type: 'string', required: true } as const
const int = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const flag = { type: 'boolean', required: true } as const
const hash = { ...text } as const
const transform = { type: 'array', items: { type: 'number' }, required: true } as const
const nullableInt = { oneOf: [{ type: 'integer', enum: [4, 8] }, { type: 'null' }], required: true } as const
const nodata = { oneOf: [{ type: 'number' }, { type: 'string', enum: ['NaN', 'Infinity', '-Infinity'] }, { type: 'null' }], required: true } as const
export const parameters = {
  input: { ...text, description: 'Session-relative local GeoTIFF; internal mask supported, external sidecars rejected. Stored scalar values, no scale/offset.' },
  output: { ...text, description: 'New Session-relative .tif/.tiff file under authorized roots; parent exists. Receipt returned separately.' },
  band: { ...int },
  mode: { ...text, enum: ['INTERVAL_CLASSIFY', 'CONNECTED_REGIONS'] },
  breaks: { type: 'array', items: { type: 'number' }, required: true, description: 'Interval mode: 2–257 finite increasing boundaries. Use [a,b) except [a,b] for the last class. Region mode: [].' },
  classes: { type: 'array', items: { type: 'integer' }, required: true, description: 'Interval mode: unique codes, length breaks.length-1. Region mode: [].' },
  connectivity: { ...nullableInt, description: 'Region mode: 4 or 8 for equal-valued classes. Interval mode: null.' },
  minimumRegionPixels: { ...int, description: '1 only. Small-region merging is unsupported.' },
  intervalRule: { ...text },
  outOfRange: { ...text, description: 'Outside bounded intervals becomes NoData. Last upper boundary is included.' },
  nodataPolicy: { ...text, description: 'Source NoData, mask-invalid and nonfinite cells remain invalid; output encoding is 0.' },
} as const
export type Request = import('@deepseek-ai/dsh-tools').InferArgs<typeof parameters>
const counts = { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { code: int, pixels: int } } } as const
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  success: { ...flag }, tool: text,
  plugin: text, pluginVersion: text, executionId: text,
  mode: parameters.mode, status: { ...text, enum: ['EMPTY', 'COMPLETED'] },
  source: { type: 'object', required: true, additionalProperties: false, properties: { path: text, sha256: hash, bytes: int, band: int, crs: text, transform, width: int, height: int, nodata, dtype: text, maskFlags: int } },
  parameters: { type: 'object', required: true, additionalProperties: false, properties: parameters },
  output: { type: 'object', required: true, additionalProperties: false, properties: { path: text, sha256: hash, bytes: int, dtype: { ...text, enum: ['Byte', 'UInt16'] }, nodata: int, width: int, height: int, crs: text, transform } },
  qc: { type: 'object', required: true, additionalProperties: false, properties: { inputStable: { ...flag }, gridPreserved: { ...flag }, readbackPassed: { ...flag }, totalPixels: int, validPixels: int, sourceInvalidPixels: int, nonfinitePixels: int, outOfRangePixels: int, nodataPixels: int, classCounts: counts, componentCount: int, regions: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: int, classCode: int, pixels: int } } } } },
  algorithm: { type: 'object', required: true, additionalProperties: false, properties: { name: { ...text, enum: ['GDAL Polygonize + Rasterize', 'GDAL raster reclassify'] }, version: text, connectivity: nullableInt } },
  scienceStatus: text, limitations: { type: 'array', items: { type: 'string' }, required: true },
  context: { type: 'object', required: true, additionalProperties: false, properties: { sessionId: text, callId: text } }, startedAt: number, completedAt: number,
} } as const
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
const schema = valueSchemaSpecToJsonSchema(outputSpec)
/**
 * @param value - Worker JSON.
 * @param request - Authenticated native request.
 * @param limits - Resolved host budgets for the call.
 * @returns Receipt bound to the requested paths, mode and counts.
 */
export function parseReceipt(value: unknown, request: Request, limits: Required<Config>): Receipt {
  const fail = (): never => { throw Object.assign(new Error('OUTPUT_QC_FAILED: Invalid receipt; inspect destination before retrying'), { code: 'OUTPUT_QC_FAILED' }) }
  if (validateJsonSchemaValue(schema, value, '').length) fail()
  const r = value as Receipt, q = r.qc
  const maxPixels = request.mode === 'INTERVAL_CLASSIFY' ? limits.maxIntervalCells : limits.maxCells
  if (r.source.width <= 0 || r.source.height <= 0 || q.totalPixels > maxPixels || q.componentCount > limits.maxRegions
    || r.source.bytes > limits.maxFileBytes || r.output.bytes > limits.maxFileBytes || Buffer.byteLength(JSON.stringify(r)) > 524288) fail()
  if (!/^[a-f0-9]{64}$/.test(r.source.sha256) || !/^[a-f0-9]{64}$/.test(r.output.sha256)) fail()
  if (r.success !== true || r.tool !== 'raster.classify_regions' || r.plugin !== 'gis-raster-classification' || r.pluginVersion !== '1.0.0' || r.scienceStatus !== 'EXPLORATORY_ONLY') fail()
  if (r.source.transform.length !== 6 || r.output.transform.length !== 6) fail()
  if (r.output.nodata !== 0 || q.inputStable !== true || q.gridPreserved !== true || q.readbackPassed !== true) fail()
  if (JSON.stringify(r.parameters) !== JSON.stringify(request) || r.mode !== request.mode
    || r.output.path !== request.output || r.source.path !== request.input || r.source.band !== request.band) fail()
  if (r.output.width !== r.source.width || r.output.height !== r.source.height || r.output.crs !== r.source.crs
    || JSON.stringify(r.source.transform) !== JSON.stringify(r.output.transform)) fail()
  if (q.totalPixels !== r.source.width * r.source.height || q.validPixels + q.nodataPixels !== q.totalPixels || q.nodataPixels !== q.sourceInvalidPixels + q.nonfinitePixels + q.outOfRangePixels || q.classCounts.reduce((n, c) => n + c.pixels, 0) !== q.validPixels || (r.status === 'EMPTY') !== (q.validPixels === 0)) fail()
  if (q.regions.length !== q.componentCount || request.mode === 'INTERVAL_CLASSIFY' && q.componentCount !== 0 || request.mode === 'CONNECTED_REGIONS' && q.regions.reduce((n, g) => n + g.pixels, 0) !== q.validPixels) fail()
  return r
}
