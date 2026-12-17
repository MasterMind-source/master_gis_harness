/** Strict technical map checks and explicit UNKNOWN legal review findings. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const boolean = { type: 'boolean', required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
export const complianceTool = 'map.compliance_check'
export const complianceParameters = {
  map: { ...text, description: 'Workspace-relative PNG produced by a map tool.' },
  metadata: { ...text, description: 'Workspace-relative map metadata JSON.' },
  rules: { ...text, description: 'Workspace-relative versioned technical and legal rule-set JSON.' },
} as const
const check = { type: 'object', additionalProperties: false, properties: {
  id: text, category: text, result: { ...text, enum: ['PASS', 'FAIL', 'UNKNOWN'] },
  reviewRequired: boolean, message: text,
} } as const
export const complianceOutput = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: complianceTool }, sessionId: text, callId: text,
  inputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: file }, required: true },
  report: { ...item, properties: { ...file, mediaType: { ...text, const: 'application/json' } } },
  summary: { ...item, properties: {
    overall: { ...text, enum: ['PASS', 'FAIL', 'UNKNOWN'] },
    technicalStatus: { ...text, enum: ['PASS', 'FAIL', 'UNKNOWN'] },
    legalStatus: { ...text, const: 'UNKNOWN' }, reviewRequired: { type: 'boolean', required: true },
    ruleSetId: text, ruleSetVersion: text, checks: { type: 'array', items: check, required: true },
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = InferArgs<typeof complianceParameters>
export type Receipt = InferValue<typeof complianceOutput>
export interface CallIdentity { sessionId: string; callId: string }
const outputSchema = valueSchemaSpecToJsonSchema(complianceOutput)
export function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid compliance receipt') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  const match = (entry: Receipt['inputs'][number] | undefined, path: string, limit = config.maxFileBytes) =>
    entry?.path === path && /^[a-f0-9]{64}$/.test(entry.sha256)
      && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= limit
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId || receipt.inputs.length !== 3
    || !match(receipt.inputs[0], request.map) || !match(receipt.inputs[1], request.metadata) || !match(receipt.inputs[2], request.rules)
    || !match(receipt.report, 'compliance-report.json', config.maxOutputBytes) || new Set(receipt.inputs.map(x => x.path)).size !== 3) fail()
  return receipt
}
