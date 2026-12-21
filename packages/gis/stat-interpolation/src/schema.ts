/** Fixed and bounded JSON parameters and public Tool receipt types. */
import { decodedInput, decodedSourcesSpec } from './decoded-source.ts'
import { receiptFields } from './v8.ts'
import type { ParameterSchemaSpec, InferValue } from '@deepseek-ai/dsh-tools'

const fields = (properties: ParameterSchemaSpec) => ({ type: 'object' as const, additionalProperties: false, properties })
const text = { type: 'string' as const }
const number = { type: 'number' as const }
const integer = { type: 'integer' as const }
export type Request = {
  input: string
  outputDir: string
  layer: string
  valueField: string
  method: 'idw'
  crs: string
  extent: number[]
  cellSize: number
  valueUnit: string
  observationSupport: string
  duplicatePolicy: 'reject'
  missingPolicy: 'reject' | 'exclude'
  missingSentinels: number[]
  extrapolation: 'inside_hull_only'
  idw: { power: number; neighbors: number; maxPoints: number; radius: number }
  validation: { scheme: 'spatial_block'; folds: number; blockSize: number; seed: number }
}
export const parameters = {
  input: { ...decodedInput, description: 'Session-relative point GeoPackage or GeoParquet path, or a GeoParquet decode reference.' },
  outputDir: { ...text, required: true, description: 'New Session-relative output directory; never overwrites.' },
  layer: { ...text, required: true, description: 'Exact stored point-layer name.' },
  valueField: { ...text, required: true, description: 'Exact finite numeric observation field; Boolean values are rejected.' },
  method: { ...text, const: 'idw', required: true, description: 'Fixed method.' },
  crs: { ...text, required: true, description: 'Projected EPSG code, e.g. EPSG:26910; input must declare this exact two-axis metre or foot CRS.' },
  extent: { type: 'array', items: number, required: true, description: 'Finite [xmin,ymin,xmax,ymax] in CRS units; spans divide into whole cells.' },
  cellSize: { ...number, required: true, description: 'Positive square-pixel size in projected CRS units.' },
  valueUnit: { ...text, required: true, description: 'ASCII measurement unit, or 1 for dimensionless data. No conversion.' },
  observationSupport: { ...text, required: true, description: 'Declare the common observation time and spatial support.' },
  duplicatePolicy: { ...text, const: 'reject', required: true, description: 'Reject every exact duplicate XY; no aggregation is available.' },
  missingPolicy: { type: 'string', enum: ['reject', 'exclude'], required: true, description: 'Reject missing/sentinel values or exclude and count them explicitly.' },
  missingSentinels: { type: 'array', items: number, required: true, description: 'Up to 32 distinct finite sentinels.' },
  extrapolation: { ...text, const: 'inside_hull_only', required: true, description: 'Predictions outside the sample convex hull are NoData.' },
  idw: { ...fields({
    power: { ...number, required: true, description: 'Inverse-distance power [0.1,10].' },
    neighbors: { ...integer, required: true, description: 'Minimum contributing points; no greater than maxPoints.' },
    maxPoints: { ...integer, required: true, description: 'Maximum circular-neighborhood points [1,512].' },
    radius: { ...number, required: true, description: 'Finite positive circular search radius in CRS units.' },
  }), required: true, description: 'Fixed GDAL invdistnn settings; smoothing is zero.' },
  validation: { ...fields({
    scheme: { ...text, const: 'spatial_block', required: true, description: 'Deterministic spatial block cross-validation.' },
    folds: { ...integer, required: true, description: '3–20 folds; every training and held-out partition must be usable.' },
    blockSize: { ...number, required: true, description: 'Positive block size in CRS units.' },
    seed: { ...integer, required: true, description: 'Unsigned 32-bit block assignment seed.' },
  }), required: true, description: 'Fixed grid-origin block assignment. Insufficient or zero-coverage designs fail.' },
} as const satisfies ParameterSchemaSpec
const count = { ...integer, required: true } as const
const scalar = { ...number, required: true } as const
const labelField = { ...text, required: true } as const
const nullableError = { oneOf: [number, { type: 'null' }], required: true } as const
const holdouts = {
  test_count: count, predicted_count: count, unpredicted_count: count, coverage: scalar,
} as const
const fold = {
  type: 'object', additionalProperties: false,
  properties: {
    fold_id: count, train_count: count, ...holdouts,
    bias: nullableError, mae: nullableError, rmse: nullableError,
  },
} as const
/** Compact spatial-block validation. Errors use predicted holdouts only. */
export const receiptSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    status: { type: 'string', const: 'exploratory', required: true },
    backend: { type: 'string', const: 'gdal_grid:invdistnn', required: true },
    backendVersion: labelField, runId: labelField, prediction: labelField, summary: labelField,
    validation: labelField, manifest: labelField, manifestSha256: labelField, sourceSha256: labelField,
    validCells: count, totalCells: count, coverage: scalar,
    cv: {
      type: 'object', additionalProperties: false, required: true,
      properties: {
        scheme: { type: 'string', const: 'spatial_block', required: true }, folds: count, unit: labelField,
        metrics: {
          type: 'object', additionalProperties: false, required: true,
          properties: { ...holdouts, bias: scalar, mae: scalar, rmse: scalar },
        },
        per_fold: { type: 'array', items: fold, required: true },
      },
    },
  },
} as const
/** Validated worker reply before host publication. */
export type Receipt = InferValue<typeof receiptSchema>
/** Published receipt schema with the verified primary prediction artifact. */
export const publishedSchema = {
  ...receiptSchema,
  properties: {
    ...receiptSchema.properties,
    ...receiptFields,
    decodedSources: decodedSourcesSpec,
    metricFacts: { type: 'array', items: {
      type: 'object', additionalProperties: false, properties: {
        dataset: labelField, split: labelField, name: labelField, definition: labelField, unit: labelField,
        formulaVersion: labelField, sourceField: labelField,
      },
    } },
    validationSha256: text,
    tool: { ...labelField, const: 'spatial.interpolate' },
    plugin: { ...labelField, const: 'gis-stat-interpolation' },
    pluginVersion: labelField, sessionId: labelField, callId: labelField,
  },
} as const
/** Published interpolation result serialized into the Session. */
export type PublishedReceipt = InferValue<typeof publishedSchema>
/** Native output definition and lossless Session rendering. */
export const outputSpec = {
  schema: publishedSchema,
  render: (_args: unknown, value: PublishedReceipt) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}
export function validateRequest(value: Record<string, unknown>, maxCells: number): Request {
  function fail(): never { throw Object.assign(new Error('INTERPOLATION_PARAMETER: Unsupported or out-of-range request'), { code: 'PARAMETER' }) }
  function exact(obj: unknown, keys: string[]): obj is Record<string, unknown> {
    return obj !== null && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key))
  }
  if (!exact(value, Object.keys(parameters))) fail()
  const req = value
  const path = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\\:|\0]/.test(v) && !v.startsWith('/') && v.split('/').every(part => part && part !== '.' && part !== '..')
  const safe = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  const bounded = (v: unknown, min: number, max: number, int = false): v is number =>
    safe(v) && v >= min && v <= max && (!int || Number.isSafeInteger(v))
  const label = (v: unknown, limit: number) => typeof v === 'string' && v.length > 0 && v.length <= limit && v.trim() === v && Array.from(v).every(c => c >= ' ' && c !== '\x7f')
  if (!path(req.input) || typeof req.input !== 'string' || !/\.(?:gpkg|(?:geo)?parquet)$/iu.test(req.input) || !path(req.outputDir) || typeof req.outputDir !== 'string' || !req.outputDir.split('/').every((part: string) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
      || !label(req.layer, 128) || !label(req.valueField, 128) || req.method !== 'idw'
      || typeof req.crs !== 'string' || !/^EPSG:[1-9][0-9]{0,5}$/.test(req.crs) || req.crs === 'EPSG:4326' || req.crs === 'EPSG:4269' || req.crs === 'EPSG:3857'
      || typeof req.valueUnit !== 'string' || !label(req.valueUnit, 32) || !/^[\x21-\x7e]+$/.test(req.valueUnit) || /^(unknown|unspecified|n\/a|\?|-)$/i.test(req.valueUnit)
      || typeof req.observationSupport !== 'string' || !label(req.observationSupport, 256) || req.duplicatePolicy !== 'reject'
      || !['reject','exclude'].includes(String(req.missingPolicy)) || req.extrapolation !== 'inside_hull_only') fail()
  if (!Array.isArray(req.extent) || req.extent.length !== 4 || !req.extent.every(v => bounded(v, -1e9, 1e9))
      || !bounded(req.cellSize, 1e-4, 1e9)) fail()
  const extent = req.extent
  const [xmin, ymin, xmax, ymax] = extent as [number, number, number, number]
  if (xmin >= xmax || ymin >= ymax) fail()
  const cell = req.cellSize
  const width = (xmax - xmin) / cell, height = (ymax - ymin) / cell
  if (Math.round(width) < 1 || Math.round(height) < 1
      || Math.abs(width - Math.round(width)) > 1e-8 || Math.abs(height - Math.round(height)) > 1e-8
      || Math.round(width) > 8192 || Math.round(height) > 8192 || Math.round(width) * Math.round(height) > maxCells) fail()
  if (!exact(req.idw, ['power','neighbors','maxPoints','radius'])) fail()
  const idw = req.idw
  const power = idw.power, maxPoints = idw.maxPoints, neighbors = idw.neighbors, radius = idw.radius
  if (!bounded(power, .1, 10) || !bounded(maxPoints, 1, 512, true)
      || !bounded(neighbors, 1, maxPoints, true) || !bounded(radius, 1e-4, 1e9)) fail()
  if (!Array.isArray(req.missingSentinels) || req.missingSentinels.length > 32
      || !req.missingSentinels.every(v => bounded(v, -1e100, 1e100))
      || new Set(req.missingSentinels).size !== req.missingSentinels.length) fail()
  if (!exact(req.validation,['scheme','folds','blockSize','seed'])) fail()
  const cv = req.validation
  if (cv.scheme !== 'spatial_block' || !bounded(cv.folds,3,20,true) || !bounded(cv.blockSize,1e-4,1e9) || !bounded(cv.seed,0,2**32-1,true)) fail()
  return req as Request
}
