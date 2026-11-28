/** Tool parameters and validation for the worker receipt. @module */
import { type InferArgs, type InferValue, validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'

/** Tool owned by the point-cloud processing plugin. */
export const tool = 'pointcloud.filter'

/** The single inclusive range recipe. */
export const parameters = {
  input: { type: 'string', required: true, description: 'Workspace-relative uncompressed LAS 1.2 point format 0 without VLRs.' },
  output: { type: 'string', required: true, description: 'New workspace-relative .las file in an existing directory.' },
  dimension: { type: 'string', enum: ['Z', 'Intensity'], required: true, description: 'Z uses the input coordinate units. Intensity uses unsigned LAS values.' },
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
export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  tool: { type: 'string', const: tool, required: true },
  input: file,
  output: file,
  removed: { type: 'integer', required: true },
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

const receiptSchema = valueSchemaSpecToJsonSchema(outputSpec)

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
  const receipt = value as Receipt
  const { provenance } = receipt
  if (receipt.input.path !== request.input || receipt.output.path !== request.output
    || provenance.sessionId !== identity.sessionId || provenance.callId !== identity.callId
    || provenance.parameters.dimension !== request.dimension || provenance.parameters.minimum !== request.minimum
    || provenance.parameters.maximum !== request.maximum
    || ![receipt.input.sha256, receipt.output.sha256, provenance.binarySha256].every(hash => /^[a-f0-9]{64}$/.test(hash))
    || receipt.output.pointCount + receipt.removed !== receipt.input.pointCount) {
    throw new FilterError('RECOVERY_REQUIRED', 'Filter receipt conflicts with the invocation. Check the destination before retrying.')
  }
  return receipt
}
