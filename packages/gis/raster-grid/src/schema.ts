/** Explicit grid requests and bounded receipts at the worker JSON interface. @module */
import { outputSpec as descriptorSpec, parseDescriptor } from './descriptor.ts'
import { rasterSource, decodedSourcesSpec } from './decoded-source.ts'
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
const text = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const flag = { type: 'boolean', required: true } as const
const strings = { type: 'array', items: { type: 'string' }, required: true } as const
const nullableText = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const path = rasterSource
const common = {
  reference: { ...path, description: 'Template raster: exact output CRS, width, height and affine. North-up only.' },
  output: { ...text, description: 'New Session-relative output directory; authorized parent must exist. Never overwritten.' },
  resampling: { ...text, enum: ['nearest', 'bilinear'], description: 'Explicit interpolation choice; categorical data requires nearest.' },
  dataKind: { ...text, enum: ['continuous', 'categorical'], description: 'Value semantics; does not certify radiometry or scientific comparability.' },
} as const
export const pairParameters = { ...common, target: path, mode: { ...text, enum: ['check', 'align'], description: 'check rejects unequal grids; align resamples only if needed. Both require same CRS, full extent coverage and compatible bands/NoData.' } } as const
export const warpParameters = { ...common, input: path, coverage: { ...text, enum: ['require-full', 'allow-partial-nodata'], description: 'require-full requires coverage of every reference pixel center; partial requires source-declared NoData, used for uncovered cells.' } } as const
export type PairRequest = import('@deepseek-ai/dsh-tools').InferArgs<typeof pairParameters>
export type WarpRequest = import('@deepseek-ai/dsh-tools').InferArgs<typeof warpParameters>
/** Pixel-center clipping on the source grid, with optional bounds and geometric mask. */
export const clipParameters = {
  input: path,
  polygon: { ...text, description: 'Session-relative single-layer .gpkg of valid Polygon or MultiPolygon features in the raster CRS. Holes are excluded.' },
  output: common.output,
  cropToBounds: { type: 'boolean', description: 'Shrink to the polygon bounds on whole source pixels. Omit or set false to retain the full grid.' },
  writeMask: { type: 'boolean', description: 'Write mask.tif (Byte, inside 1 including missing data, outside 0). Forced without source NoData or a sentinel, otherwise off by default.' },
  sentinel: { type: 'number', description: 'Only for a source without NoData. Must be exactly representable and absent from every valid source band. Omit to use an internal validity mask.' },
} as const
/** Authorized polygon operation. */
export type ClipRequest = { tool: 'raster.clip_by_polygon' } & import('@deepseek-ai/dsh-tools').InferArgs<typeof clipParameters>
export type Request = ClipRequest
  | ({ tool: 'raster.prepare_pair' } & PairRequest)
  | ({ tool: 'raster.warp_to_grid' } & WarpRequest)
type RasterKeys = 'input' | 'reference' | 'target'
type Paths<T> = { [K in keyof T]: K extends RasterKeys ? string : T[K] }
/** Grid requests with resolved staging paths. */
export type WorkerRequest = Paths<Request>

// Raster descriptors retain raster-io field semantics; receipt JSON is finite and bounded by the worker output cap.
const descriptor = { ...descriptorSpec, required: true } as const
const openObject = { type: 'object', additionalProperties: true, required: true } as const
const { tool: _descriptorTool, path: _descriptorPath, files: _descriptorFiles,
  success: _descriptorSuccess, ...preparedProperties } = descriptorSpec.properties
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  decodedSources: decodedSourcesSpec,
  success: { ...flag, const: true }, tool: { ...text, enum: ['raster.prepare_pair', 'raster.warp_to_grid'] }, plugin: { ...text, const: 'gis-raster-grid' }, pluginVersion: { ...text, const: '1.0.0' }, variant: { ...text, const: 'gdal' },
  execution: { ...text, enum: ['ALREADY_GRID_ALIGNED', 'WARPED_TO_REFERENCE'] }, imageCreated: flag,
  reference: descriptor, target: descriptor, prepared: { oneOf: [{ type: 'object', additionalProperties: false, properties: preparedProperties }, { type: 'null' }], required: true },
  qc: { type: 'object', required: true, additionalProperties: false, properties: {
    GRID_ALIGNED: { ...flag, const: true }, CONTENT_REGISTRATION: { ...text, const: 'UNVERIFIED' }, RADIOMETRY: { ...text, const: 'UNKNOWN' }, VALID_PIXEL_MASK: { ...text, const: 'UNVERIFIED' },
    coveredPixelCenters: integer, referencePixels: integer, coverageFraction: number, validPixelsPerBand: { type: 'array', items: { type: 'integer' }, required: true },
  } },
  warnings: strings, limitations: strings,
  backend: { type: 'object', required: true, additionalProperties: false, properties: { name: { ...text, const: 'GDAL' }, version: text, projVersion: text, axisOrder: { ...text, const: 'traditional GIS XY' }, network: { ...text, const: 'disabled' } } },
  output: { type: 'object', required: true, additionalProperties: false, properties: { directory: text, image: nullableText, qc: text, manifest: text } },
  files: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { path: text, sha256: text, size: integer } } },
  parameters: openObject, startedAt: number, completedAt: number, context: openObject,
} } as const
const shared = outputSpec.properties
/** Polygon receipt keeps geometric coverage separate from per-band validity. */
export const clipOutput = { type: 'object', additionalProperties: false, properties: {
  decodedSources: decodedSourcesSpec,
  success: shared.success, tool: { ...text, const: 'raster.clip_by_polygon' }, plugin: shared.plugin,
  pluginVersion: shared.pluginVersion, variant: shared.variant, backend: shared.backend,
  target: descriptor, prepared: { type: 'object', required: true, additionalProperties: false, properties: preparedProperties },
  polygon: { ...shared.files.items, required: true, properties: { ...shared.files.items.properties, parts: integer, holes: integer } },
  qc: { type: 'object', required: true, additionalProperties: false, properties: {
    columnOffset: integer, rowOffset: integer, coveredPixelCenters: integer, validPixelsPerBand: shared.qc.properties.validPixelsPerBand,
  } },
  output: { ...shared.output, properties: { ...shared.output.properties, image: text, mask: nullableText } },
  files: shared.files, parameters: openObject, context: openObject, startedAt: number, completedAt: number,
} } as const
/** Verified clipping result. */
export type ClipReceipt = import('@deepseek-ai/dsh-tools').InferValue<typeof clipOutput>
const clipSchema = valueSchemaSpecToJsonSchema(clipOutput)
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)
/** @param value - untrusted worker JSON. @param request - authorized operation. @returns validated receipt. */
export function parseReceipt(value: unknown, request: WorkerRequest): Receipt | ClipReceipt {
  const fail = (): never => { throw Object.assign(new Error('CONTRACT: Invalid grid receipt; publication state unknown, inspect output manifest'), { code: 'CONTRACT' }) }
  if (request.tool === 'raster.clip_by_polygon') {
    if (validateJsonSchemaValue(clipSchema, value, '').length) fail()
    const result = value as ClipReceipt
    const { target, prepared, polygon, qc, output, files } = result
    parseDescriptor(target, request.input)
    const validFile = (file: typeof files[number]) => /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.size) && file.size > 0
    if (polygon.path !== request.polygon || !validFile(polygon) || polygon.parts < 1 || polygon.holes < 0) fail()
    if (Object.keys(request).length !== Object.keys(result.parameters).length
      || Object.entries(request).some(([k, v]) => result.parameters[k] !== v)) fail()
    const nd = request.sentinel ?? target.bands[0]?.noData
    const mask = request.writeMask || nd === null ? `${request.output}/mask.tif` : null
    if (output.directory !== request.output || output.image !== `${request.output}/image.tif` || output.mask !== mask ||
        output.manifest !== `${request.output}/manifest.json` || output.qc !== `${request.output}/qc.json`) fail()
    if (files.length !== (mask ? 2 : 1) || files.some((file, i) => !validFile(file) || file.path !== (i ? mask : output.image))) fail()
    const { columnOffset: x, rowOffset: y, coveredPixelCenters: count } = qc
    const { width, height, transform } = prepared
    const gt = target.transform as [number, number, number, number, number, number] | null
    if (!gt || !transform || !target.crsWkt || !prepared.crsWkt || prepared.driver !== 'GTiff' ||
        x < 0 || y < 0 || width < 1 || height < 1 || x + width > target.width || y + height > target.height ||
        (!request.cropToBounds && (width !== target.width || height !== target.height))) return fail()
    const expected = [...gt]
    expected[0] = gt[0] + x * gt[1] + y * gt[2]
    expected[3] = gt[3] + x * gt[4] + y * gt[5]
    if (JSON.stringify(expected) !== JSON.stringify(transform) || prepared.bandCount !== target.bandCount ||
        prepared.bands.length !== target.bandCount || prepared.bands.some((band, i) => band.noData !== nd ||
          (['band', 'dataType', 'scale', 'offset', 'description', 'unit'] as const).some(k => band[k] !== target.bands[i]?.[k]))) fail()
    if (count < 1 || count > width * height || qc.validPixelsPerBand.length !== target.bandCount ||
        qc.validPixelsPerBand.some(n => n < 0 || n > count)) fail()
    return result
  }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  parseDescriptor(receipt.reference, request.reference)
  parseDescriptor(receipt.target, request.tool === 'raster.prepare_pair' ? request.target : request.input)
  if (receipt.tool !== request.tool || receipt.output.directory !== request.output || receipt.output.qc !== `${request.output}/qc.json` || receipt.output.manifest !== `${request.output}/manifest.json`) fail()
  if (receipt.imageCreated !== (receipt.execution === 'WARPED_TO_REFERENCE') || receipt.files.length !== (receipt.imageCreated ? 1 : 0) || receipt.output.image !== (receipt.imageCreated ? `${request.output}/image.tif` : null)) fail()
  if (receipt.parameters.tool !== request.tool || Object.entries(request).some(([key, value]) => receipt.parameters[key] !== value)) fail()
  if (receipt.imageCreated !== (receipt.prepared !== null)) fail()
  if (receipt.prepared !== null) {
    const prepared = receipt.prepared
    if (prepared.width !== receipt.reference.width || prepared.height !== receipt.reference.height
      || prepared.bandCount !== receipt.target.bandCount
      || JSON.stringify(prepared.transform) !== JSON.stringify(receipt.reference.transform)) fail()
    if (prepared.bands.length !== receipt.target.bands.length || prepared.bands.some((band, i) => ['noData', 'scale', 'offset', 'unit', 'description', 'dataType'].some(key => band[key as keyof typeof band] !== receipt.target.bands[i]?.[key as keyof typeof band]))) fail()
  }
  if (receipt.qc.referencePixels !== receipt.reference.width * receipt.reference.height
    || receipt.qc.validPixelsPerBand.length !== receipt.target.bandCount) fail()
  if (receipt.files.some(f => f.path !== receipt.output.image || !/^[a-f0-9]{64}$/.test(f.sha256)
    || !Number.isSafeInteger(f.size) || f.size <= 0)) fail()
  if (receipt.qc.referencePixels <= 0 || receipt.qc.coveredPixelCenters <= 0
    || receipt.qc.coveredPixelCenters > receipt.qc.referencePixels
    || receipt.qc.coverageFraction !== receipt.qc.coveredPixelCenters / receipt.qc.referencePixels
    || !receipt.qc.validPixelsPerBand.length || receipt.qc.validPixelsPerBand.some(n => n <= 0 || n > receipt.qc.referencePixels)) fail()
  return receipt
}
