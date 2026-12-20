/** Closed descriptor validation at the Python process JSON interface. @module */
import { rasterSource, decodedSourcesSpec } from './decoded-source.ts'
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const nullableText = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const nullableNumber = { oneOf: [{ type: 'number' }, { type: 'null' }], required: true } as const
const nullableArray = { oneOf: [{ type: 'array', items: { type: 'number' } }, { type: 'null' }], required: true } as const
export const parameters = { input: rasterSource } as const
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  decodedSources: decodedSourcesSpec,
  success: { type: 'boolean', const: true, required: true }, tool: { ...text, const: 'raster.inspect' }, path: text,
  driver: { ...text, enum: ['ENVI', 'GTiff'] }, width: integer, height: integer, bandCount: integer,
  bands: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    band: integer, dataType: text, description: text, wavelength: nullableText, wavelengthUnit: nullableText,
    noData: { oneOf: [{ type: 'number' }, { type: 'string', enum: ['NaN', 'Infinity', '-Infinity'] }, { type: 'null' }], required: true },
    scale: nullableNumber, offset: nullableNumber, unit: nullableText,
  } } },
  crsWkt: nullableText, transform: nullableArray, resolution: nullableArray, bounds: nullableArray,
  files: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    role: { ...text, enum: ['raster', 'header'] }, path: text, size: integer, sha256: text, modifiedAt: text,
  } } },
  layout: { oneOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, properties: { interleave: { ...text, enum: ['bsq', 'bil', 'bip'] }, byteOrder: integer, headerOffset: integer, expectedBytes: integer } }], required: true },
  science: { type: 'object', required: true, additionalProperties: false, properties: {
    radiometry: { ...text, const: 'UNKNOWN' }, acquisitionDate: { ...text, const: 'UNVERIFIED' }, registration: { ...text, const: 'UNVERIFIED' }, cloudShadowMask: { ...text, const: 'UNVERIFIED' }, forestMask: { ...text, const: 'UNVERIFIED' },
  } },
  warnings: { type: 'array', items: { type: 'string' }, required: true }, missing: { type: 'array', items: { type: 'string' }, required: true }, gdalVersion: text,
} } as const
export type Descriptor = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
export const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)
/**
 * @param value - untrusted worker JSON.
 * @param input - requested relative path.
 * @returns complete descriptor; throws CONTRACT on invalid JSON.
 */
export function parseDescriptor(value: unknown, input: string): Descriptor {
  const fail = (): never => { throw Object.assign(new Error('CONTRACT: Invalid raster descriptor'), { code: 'CONTRACT' }) }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const result = value as Descriptor
  if (result.path !== input
    || !Number.isSafeInteger(result.width) || result.width <= 0
    || !Number.isSafeInteger(result.height) || result.height <= 0
    || result.bandCount < 1 || result.bandCount > 32 || result.bands.length !== result.bandCount) fail()
  for (const [i, band] of result.bands.entries()) if (band.band !== i + 1 || !band.dataType) fail()
  for (const [field, length] of [[result.transform, 6], [result.resolution, 2], [result.bounds, 4]] as const) {
    if (field !== null && (field.length !== length || !field.every(Number.isFinite))) fail()
  }
  if (result.files.length !== (result.driver === 'ENVI' ? 2 : 1) || result.files[0]?.path !== input || result.files[0].role !== 'raster') fail()
  if (result.driver === 'ENVI' && (result.files[1]?.path !== input.slice(0, -4) + '.hdr' || result.files[1].role !== 'header' || !result.layout)) fail()
  if (result.driver === 'GTiff' && result.layout !== null) fail()
  if (result.files.some(f => !/^[a-f0-9]{64}$/.test(f.sha256)
    || !Number.isSafeInteger(f.size) || f.size <= 0 || !Number.isFinite(Date.parse(f.modifiedAt)))) fail()
  if (!result.warnings.includes('FULL_RASTER_NOT_VALIDATED: only one pixel per band was probed')) fail()
  return result
}
