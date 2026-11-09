/** Explicit grid requests and bounded receipts at the worker JSON interface. @module */
import { outputSpec as descriptorSpec, parseDescriptor } from './descriptor.ts'
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
const text = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const flag = { type: 'boolean', required: true } as const
const strings = { type: 'array', items: { type: 'string' }, required: true } as const
const nullableText = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const path = { ...text, description: 'Existing Session-relative .tif/.tiff or ENVI .dat with same-stem .hdr, within host trusted roots.' }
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
export type Request = ({ tool: 'raster.prepare_pair' } & PairRequest) | ({ tool: 'raster.warp_to_grid' } & WarpRequest)
// Raster descriptors retain raster-io field semantics; receipt JSON is finite and bounded by the worker output cap.
const descriptor = { ...descriptorSpec, required: true } as const
const openObject = { type: 'object', additionalProperties: true, required: true } as const
const { tool: _descriptorTool, path: _descriptorPath, files: _descriptorFiles, success: _descriptorSuccess, ...preparedProperties } = descriptorSpec.properties
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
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
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)
/** @param value - untrusted worker JSON. @param request - authorized operation. @returns validated receipt. */
export function parseReceipt(value: unknown, request: Request): Receipt {
  const fail = (): never => { throw Object.assign(new Error('CONTRACT: Invalid grid receipt; publication state unknown, inspect output manifest'), { code: 'CONTRACT' }) }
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
    if (prepared.width !== receipt.reference.width || prepared.height !== receipt.reference.height || prepared.bandCount !== receipt.target.bandCount || JSON.stringify(prepared.transform) !== JSON.stringify(receipt.reference.transform)) fail()
    if (prepared.bands.length !== receipt.target.bands.length || prepared.bands.some((band, i) => ['noData', 'scale', 'offset', 'unit', 'description', 'dataType'].some(key => band[key as keyof typeof band] !== receipt.target.bands[i]?.[key as keyof typeof band]))) fail()
  }
  if (receipt.qc.referencePixels !== receipt.reference.width * receipt.reference.height || receipt.qc.validPixelsPerBand.length !== receipt.target.bandCount) fail()
  if (receipt.files.some(f => f.path !== receipt.output.image || !/^[a-f0-9]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size <= 0)) fail()
  if (receipt.qc.referencePixels <= 0 || receipt.qc.coveredPixelCenters <= 0 || receipt.qc.coveredPixelCenters > receipt.qc.referencePixels || receipt.qc.coverageFraction !== receipt.qc.coveredPixelCenters / receipt.qc.referencePixels || !receipt.qc.validPixelsPerBand.length || receipt.qc.validPixelsPerBand.some(n => n <= 0 || n > receipt.qc.referencePixels)) fail()
  return receipt
}
