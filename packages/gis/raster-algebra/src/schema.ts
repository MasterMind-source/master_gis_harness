/** Native tool schemas and independent worker-receipt validation. @module */
import { rasterSource, decodedSourcesSpec } from './decoded-source.ts'
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const flag = { type: 'boolean', required: true } as const
const path = { ...text, description: 'Session workspace-relative path under host-authorized roots; output is a new directory in an existing parent.' } as const
const source = { type: 'object', additionalProperties: false, required: true, properties: { path: rasterSource, band: { ...integer } } } as const
const codes = { type: 'array', required: true, items: { type: 'number' } } as const
const mask = { type: 'object', additionalProperties: false, properties: { ...source.properties, trueValues: codes, falseValues: codes, unknownValues: codes } } as const
const outputType = { ...text, enum: ['Byte', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64'] } as const
/** Inputs and validity policy for a bounded pixel expression. */
export const algebraParameters = {
  inputs: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    ...source.properties,
    id: { ...text, description: 'Unique non-reserved input ID matching [a-z][a-z0-9_]{0,15}.' },
    missingValues: { type: 'array', items: { type: 'number' }, description: 'Optional 1..256 distinct finite raw values to treat as missing in addition to the band mask, NoData and nonfinite values.' },
  } } },
  expression: { ...text, description: 'At most 1024 UTF-8 bytes, 128 AST nodes, 32 levels. Numeric IDs/constants, + - * / %, unary + - !, comparisons, && ||, where(boolean, same-typed branches), valid(inputId), and nodata() only as a where branch. Use where(valid(a), a, 0) in per_input_validity mode to replace missing a. Arithmetic uses Float64. Division by zero and nonfinite intermediates become invalid.' },
  output: path, outputType,
  outputNoData: { required: true, oneOf: [{ type: 'string', enum: ['preserve_or_explicit'] }, { type: 'object', additionalProperties: false, properties: { value: number } }], description: 'Integer outputs require {value: sentinel}; preserve only a shared source sentinel. Valid results must not collide with NoData.' },
  maskMode: { ...text, enum: ['all_inputs_valid', 'explicit_mask', 'per_input_validity'], description: 'Only per_input_validity lets valid(id) inspect missing inputs. Direct reads of missing values stay unknown. Other modes require every input to be valid.' },
  explicitMask: { required: true, oneOf: [{ type: 'null' }, mask], description: 'Use null for all_inputs_valid, a mask for explicit_mask, and either for per_input_validity. Declare disjoint complete codes. NoData/nonfinite mask cells are unknown. Only true cells are retained.' },
  blockSize: { ...integer, enum: [128, 256, 512] },
} as const
export const reclassParameters = {
  input: source, mask: { ...mask, required: true },
  mapping: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    when: { ...text, enum: ['true'] }, minInclusive: number, maxExclusive: number, class: integer,
  } }, description: 'Finite nonoverlapping [minInclusive,maxExclusive) ranges. Only true mask cells classify; false/unknown/unmapped become NoData. Class codes must fit dtype and differ from NoData.' },
  unmapped: { ...text, enum: ['NoData'] }, output: path,
  outputType: { ...text, enum: ['Byte', 'UInt16', 'Int16', 'UInt32', 'Int32'] }, outputNoData: integer,
} as const
const nodata = { required: true, oneOf: [{ type: 'number' }, { type: 'string', enum: ['NaN'] }, { type: 'null' }] } as const
const grid = { type: 'object', additionalProperties: false, required: true, properties: {
  width: integer, height: integer, crs: text, transform: { type: 'array', required: true, items: { type: 'number' } },
} } as const
const classes = { type: 'object', required: true, additionalProperties: true } as const
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  decodedSources: decodedSourcesSpec,
  success: { ...flag, const: true }, tool: { ...text, enum: ['raster.algebra', 'raster.mask_reclass'] }, plugin: { ...text, const: 'gis-raster-algebra' }, executionId: text,
  parameters: { type: 'object', additionalProperties: true, required: true },
  ast: {
    required: true,
    oneOf: [{ type: 'null' }, {
      type: 'object', additionalProperties: false,
      properties: { nodes: integer, depth: integer, sha256: text, resultType: { ...text, enum: ['number', 'bool'] } },
    }],
  },
  inputs: {
    type: 'array', required: true,
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        path: text, band: integer,
        id: { required: true, oneOf: [{ type: 'null' }, { type: 'string' }] },
        sha256: text, dtype: text, noData: nodata, maskFlags: integer, grid,
      },
    },
  },
  output: {
    type: 'object', required: true, additionalProperties: false,
    properties: { path: text, sha256: text, sizeBytes: integer, dtype: text, noData: nodata, maskFlags: integer, grid },
  },
  qc: {
    type: 'object', additionalProperties: false, required: true,
    properties: {
      pixels: integer, valid: integer, nodata: integer,
      inputInvalid: integer, arithmeticInvalid: integer,
      maskTrue: integer, maskFalse: integer, maskUnknown: integer,
      unmapped: integer, blocks: integer, classes,
      readbackVerified: { ...flag, const: true },
      inputHashesVerified: { ...flag, const: true }, pixelSha256: text,
    },
  },
  manifest: text, limitations: { type: 'array', required: true, items: { type: 'string' } },
  backend: {
    type: 'object', required: true, additionalProperties: false,
    properties: { gdal: text, numpy: text, network: { ...text, const: 'disabled' } },
  },
  context: {
    type: 'object', required: true, additionalProperties: false,
    properties: { sessionId: text, callId: text },
  },
} } as const
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>
export type AlgebraRequest = import('@deepseek-ai/dsh-tools').InferArgs<typeof algebraParameters> & { tool: 'raster.algebra' }
export type ReclassRequest = import('@deepseek-ai/dsh-tools').InferArgs<typeof reclassParameters> & { tool: 'raster.mask_reclass' }
export type Request = AlgebraRequest | ReclassRequest
type Paths<T> = T extends { path: unknown } ? Omit<T, 'path'> & { path: string } : T
/** Algebra requests with resolved staging paths, including the optional mask. */
export type WorkerRequest = (Omit<AlgebraRequest, 'inputs' | 'explicitMask'> & {
  inputs: Paths<AlgebraRequest['inputs'][number]>[]
  explicitMask: Paths<AlgebraRequest['explicitMask']>
}) | (Omit<ReclassRequest, 'input' | 'mask'> & {
  input: Paths<ReclassRequest['input']>
  mask: Paths<ReclassRequest['mask']>
})
const schema = valueSchemaSpecToJsonSchema(outputSpec)
/** @param value - worker JSON. @param request - bound tool request. @returns verified receipt or CONTRACT rejection. */
export function parseReceipt(value: unknown, request: WorkerRequest): Receipt {
  const fail = (): never => { throw Object.assign(new Error('CONTRACT: Invalid algebra receipt'), { code: 'CONTRACT' }) }
  if (validateJsonSchemaValue(schema, value, '').length) fail()
  const result = value as Receipt
  if (result.tool !== request.tool || JSON.stringify(result.parameters) !== JSON.stringify(request)
    || result.output.path !== request.output + '/image.tif'
    || result.manifest !== request.output + '/manifest.json'
    || result.output.dtype !== request.outputType
    || !/^[a-f0-9]{64}$/.test(result.output.sha256)
    || !/^[a-f0-9]{64}$/.test(result.qc.pixelSha256)
    || result.output.sizeBytes <= 0
    || result.qc.valid + result.qc.nodata !== result.qc.pixels
    || result.output.grid.width * result.output.grid.height !== result.qc.pixels || result.qc.blocks < 1) fail()
  const expected = request.tool === 'raster.algebra'
    ? [...request.inputs, ...(request.explicitMask ? [request.explicitMask] : [])]
    : [request.input, request.mask]
  if (result.inputs.length !== expected.length) fail()
  for (const [i, input] of result.inputs.entries()) {
    if (input.path !== expected[i]?.path || input.band !== expected[i].band
      || !/^[a-f0-9]{64}$/.test(input.sha256)
      || !input.grid.transform.every(Number.isFinite)) fail()
  }
  const counts = [result.qc.pixels, result.qc.valid, result.qc.nodata,
    result.qc.inputInvalid, result.qc.arithmeticInvalid, result.qc.maskTrue,
    result.qc.maskFalse, result.qc.maskUnknown, result.qc.unmapped]
  for (const count of counts) {
    if (!Number.isSafeInteger(count) || count < 0 || count > result.qc.pixels) fail()
  }
  return result
}
