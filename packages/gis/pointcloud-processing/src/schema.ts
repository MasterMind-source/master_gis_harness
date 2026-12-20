/** Tool parameters and validation for the worker receipt. @module */
import { type InferArgs, type InferValue, validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'

/** Tool owned by the point-cloud processing plugin. */
export const tool = 'pointcloud.filter'

/** LAS ports whose native coordinate frame has no embedded CRS or units. */
export const workflowContract = {
  toolName: tool, contractVersion: '1',
  inputs: [{ name: 'input', dataType: 'las-unreferenced', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true }],
  outputs: [{ name: 'output', dataType: 'las-unreferenced', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'pointcloud_3d', idempotent: false,
} as const

/** The single inclusive range recipe. */
export const parameters = {
  input: { type: 'string', required: true, description: 'Workspace-relative uncompressed LAS 1.2 point format 0 without VLRs.' },
  output: { type: 'string', required: true, description: 'New workspace-relative .las file in an existing directory.' },
  dimension: { type: 'string', enum: ['Z', 'Intensity'], required: true, description: 'Z uses unreferenced native coordinates. Intensity uses unsigned LAS values.' },
  minimum: { type: 'number', required: true, description: 'Inclusive lower bound.' },
  maximum: { type: 'number', required: true, description: 'Inclusive upper bound, at least the lower bound.' },
} as const

const sha256 = { type: 'string', required: true } as const
const count = { type: 'integer', required: true } as const
const file = { type: 'object', required: true, additionalProperties: false, properties: {
  path: { type: 'string', required: true }, sha256, sizeBytes: count, pointCount: count,
  bounds: { type: 'array', required: true, items: { type: 'number' } },
} } as const

/** Closed result schema persisted in the native tool result. */
const workerSpec = { type: 'object', additionalProperties: false, properties: {
  tool: { type: 'string', const: tool, required: true },
  input: file,
  output: file,
  removed: { type: 'integer', required: true },
  pointSchema: { type: 'object', required: true, additionalProperties: false, properties: {
    format: { type: 'string', const: 'LAS_1_2_FORMAT_0', required: true },
    crs: { type: 'null', required: true }, coordinateUnit: { type: 'null', required: true },
    scale: { type: 'array', required: true, items: { type: 'number' } },
    offset: { type: 'array', required: true, items: { type: 'number' } },
  } },
  qc: { type: 'string', const: 'VERIFIED_READBACK', required: true },
  scientificValidation: { type: 'string', const: 'UNVERIFIED', required: true },
  provenance: { type: 'object', required: true, additionalProperties: false, properties: {
    sessionId: { type: 'string', required: true }, callId: { type: 'string', required: true },
    backend: { type: 'string', const: 'PDAL', required: true },
    version: { type: 'string', const: '2.9.3', required: true }, binarySha256: sha256,
    recipe: { type: 'string', const: 'las-range/v1', required: true },
    parameters: { type: 'object', required: true, additionalProperties: false, properties: {
      dimension: parameters.dimension, minimum: parameters.minimum, maximum: parameters.maximum,
    } },
  } },
} } as const

const receiptSchema = valueSchemaSpecToJsonSchema(workerSpec)

/** Checked LAS measurements and their binding to the complete worker readback. */
export const outputSpec = { ...workerSpec, properties: { ...workerSpec.properties,
  receiptVersion: { type: 'string', const: 'gis.receipt.v2', required: true },
  sessionId: { type: 'string', required: true },
  callId: { type: 'string', required: true },
  plugin: { type: 'string', const: 'gis-pointcloud-processing', required: true },
  pluginVersion: { type: 'string', const: '0.2.2-rc.1', required: true },
  verifiedFacts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', required: true }, value: count, unit: { type: 'string', required: true },
    definition: { type: 'string', required: true }, formulaVersion: { type: 'string', required: true },
    sourceField: { type: 'string', required: true }, readbackHash: sha256,
  } } },
  deliveryCard: { type: 'string', required: true },
} } as const

/** Receipt decoded from the worker JSON. */
export type Receipt = InferValue<typeof outputSpec>

/** Required filter request fields after tool argument decoding. */
export type Request = InferArgs<typeof parameters>

/** Native invocation identifiers associated with the receipt. */
export interface Identity { sessionId: string; callId: string }

/** Report a worker or publication failure with a stable code. */
export class FilterError extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`) }
}

/** Refuse invalid ranges before opening a sandbox.
 * @param request Filter arguments after tool argument decoding.
 */
export function validateRange({ dimension, minimum, maximum }: Request): void {
  if (![minimum, maximum].every(value => Number.isFinite(value) && Math.abs(value) <= 1e100)
    || minimum > maximum || (dimension === 'Intensity' && (minimum < 0 || maximum > 65535))) {
    throw new FilterError('INVALID_ARGUMENT', 'Use an ordered finite Z range or intensity bounds between 0 and 65535.')
  }
}

/** Decode the worker receipt and bind it to this invocation.
 * @param value Parsed worker JSON.
 * @param request Invocation arguments.
 * @param identity Session and call identifiers.
 * @returns The checked result.
 */
export function parseReceipt(value: unknown, request: Request, identity: Identity): Receipt {
  if (validateJsonSchemaValue(receiptSchema, value, '').length) {
    throw new FilterError('RECOVERY_REQUIRED', 'Invalid filter receipt. Check the destination before retrying.')
  }
  const receipt = value as InferValue<typeof workerSpec>
  const { provenance: evidence } = receipt
  if (receipt.input.path !== request.input || receipt.output.path !== request.output
    || evidence.sessionId !== identity.sessionId || evidence.callId !== identity.callId
    || evidence.parameters.dimension !== request.dimension || evidence.parameters.minimum !== request.minimum
    || evidence.parameters.maximum !== request.maximum
    || ![receipt.input.sha256, receipt.output.sha256, evidence.binarySha256].every(hash => /^[a-f0-9]{64}$/.test(hash))
    || receipt.output.pointCount + receipt.removed !== receipt.input.pointCount
    || !Number.isSafeInteger(receipt.removed) || receipt.removed < 0
    || (request.dimension === 'Z'
      && ((receipt.output.bounds[2] ?? NaN) < request.minimum || (receipt.output.bounds[5] ?? NaN) > request.maximum))
    || receipt.pointSchema.scale.length !== 3 || receipt.pointSchema.scale.some(n => !Number.isFinite(n) || n <= 0)
    || receipt.pointSchema.offset.length !== 3 || receipt.pointSchema.offset.some(n => !Number.isFinite(n))
    || [receipt.input, receipt.output].some(file =>
      !Number.isSafeInteger(file.pointCount) || file.pointCount <= 0 || file.sizeBytes !== 227 + 20 * file.pointCount
      || file.bounds.length !== 6 || file.bounds.some(n => !Number.isFinite(n))
      || file.bounds.slice(0, 3).some((n, i) => n > (file.bounds[i + 3] ?? NaN)))
    || receipt.output.bounds.slice(0, 3).some((n, i) => n < (receipt.input.bounds[i] ?? NaN)
      || (receipt.output.bounds[i + 3] ?? NaN) > (receipt.input.bounds[i + 3] ?? NaN))) {
    throw new FilterError('RECOVERY_REQUIRED', 'Filter receipt conflicts with the invocation. Check the destination before retrying.')
  }
  const bound = { ...receipt, ...identity, plugin: 'gis-pointcloud-processing', pluginVersion: '0.2.2-rc.1' } as const
  const readbackHash = createHash('sha256').update(JSON.stringify(bound)).digest('hex')
  const verifiedFacts = [
    { name: 'retainedPoints', value: receipt.output.pointCount, definition: 'Points read from the checked LAS', sourceField: 'output.pointCount' },
    { name: 'removedPoints', value: receipt.removed, definition: 'Input point count minus retained point count', sourceField: 'removed' },
  ].map(fact => ({ ...fact, unit: 'points', formulaVersion: '1', readbackHash }))
  return { ...bound, receiptVersion: 'gis.receipt.v2', verifiedFacts,
    deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n') }
}
