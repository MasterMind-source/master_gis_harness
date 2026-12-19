/** Strict technical map checks and explicit UNKNOWN legal review findings. @module */
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import { receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { RulePin } from './rule-snapshot.ts'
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
  rules: { type: 'string', description: 'Workspace-relative rule-set JSON. Supply either rules or a pinned rulePack.' },
  rulePack: { type: 'object', additionalProperties: false, properties: {
    packId: text, file: { ...text, description: 'JSON filename relative to the installed rule pack.' },
  } },
  assetSnapshotDigest: { type: 'string', description: 'Full immutable asset snapshot SHA-256 required with rulePack.' },
} as const
const check = { type: 'object', additionalProperties: false, properties: {
  id: text, category: text, result: { ...text, enum: ['PASS', 'FAIL', 'WARN', 'UNKNOWN'] },
  reviewRequired: boolean, message: text,
} } as const
const workerOutput = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: complianceTool }, sessionId: text, callId: text,
  assetSnapshotDigest: { type: 'string' },
  inputs: { type: 'array', items: { type: 'object', additionalProperties: false, properties: file }, required: true },
  report: { ...item, properties: { ...file, mediaType: { ...text, const: 'application/json' } } },
  summary: { ...item, properties: {
    overall: { ...text, enum: ['PASS', 'FAIL', 'WARN', 'UNKNOWN'] },
    technicalStatus: { ...text, enum: ['PASS', 'FAIL', 'WARN', 'UNKNOWN'] },
    legalStatus: { ...text, const: 'UNKNOWN' }, reviewRequired: yes,
    ruleSetId: text, ruleSetVersion: text, checks: { type: 'array', items: check, required: true },
  } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
export type Request = InferArgs<typeof complianceParameters>
/** Additive receipt fields bind technical counts to the checked report. */
export const complianceOutput = { ...workerOutput, properties: {
  ...workerOutput.properties, ...receiptV2Fields,
  plugin: { ...text, const: 'gis-map-compliance' }, pluginVersion: { ...text, const: '1.0.0' },
} } as const
export type Receipt = InferValue<typeof workerOutput>
export interface CallIdentity { sessionId: string; callId: string }
const outputSchema = valueSchemaSpecToJsonSchema(workerOutput)
export function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config, pin?: RulePin): Receipt {
  const fail = (): never => { throw failure('CONTRACT', 'Invalid compliance receipt') }
  if (validateJsonSchemaValue(outputSchema, value, '').length) fail()
  const receipt = value as Receipt
  const match = (entry: Receipt['inputs'][number] | undefined, path: string, limit = config.maxFileBytes) =>
    entry?.path === path && /^[a-f0-9]{64}$/.test(entry.sha256)
      && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= limit
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId || receipt.inputs.length !== 3
    || !match(receipt.inputs[0], request.map) || !match(receipt.inputs[1], request.metadata)
    || receipt.assetSnapshotDigest !== pin?.assetSnapshotDigest
    || (pin ? !match(receipt.inputs[2], pin.packId + ':' + pin.file)
      || receipt.inputs[2]?.sha256 !== pin.sha256 || receipt.inputs[2].sizeBytes !== pin.bytes
      : !request.rules || !match(receipt.inputs[2], request.rules))
    || receipt.summary.checks.some(row => row.category === 'legal' && (row.result !== 'UNKNOWN' || !row.reviewRequired))
    || !match(receipt.report, 'compliance-report.json', config.maxOutputBytes) || new Set(receipt.inputs.map(x => x.path)).size !== 3) fail()
  return receipt
}
