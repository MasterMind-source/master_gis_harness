/** Workflow and receipt declarations for checked native output. */
import { createHash } from 'node:crypto'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

/** Native tool ports, workspace authority and non-training workload. */
export const workflowContract = {
  toolName: 'gnss.inspect_observation', contractVersion: '1',
  inputs: [
    { name: 'input_path', dataType: 'rinex-observation', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true },
  ],
  outputs: [
    { name: 'inspectionRef', dataType: 'gnss-inspection', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
  ],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'standard', idempotent: false,
} as const

/** Resource broker budget for the single-threaded native recipe. */
export const governance = { workload: workflowContract.resourceClass, cpuThreads: 1 } as const

const text = { type: 'string', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const object = <const P extends ParameterSchemaSpec>(properties: P) =>
  ({ type: 'object', required: true, additionalProperties: false, properties }) as const
const artifact = object({ path: text, sha256: text, sizeBytes: { type: 'integer', required: true },
  mediaType: { ...text, const: 'application/json' } })

/** Artifact-bound evidence fields returned after semantic readback. */
export const evidenceFields = {
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  verifiedFacts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    name: text, value: { oneOf: [{ type: 'number' }, { type: 'boolean' }], required: true },
    unit: text, definition: text, formulaVersion: { ...text, const: '1' }, sourceField: text, readbackHash: text,
  } } },
  deliveryCard: text,
} as const

/** Identity and primary artifact fields added to the native summary. */
export const publicationFields = {
  ...evidenceFields, output: artifact, success: yes, tool: { ...text, const: workflowContract.toolName },
  plugin: { ...text, const: 'gis-gnss-processing' }, pluginVersion: { ...text, const: '0.1.0' }, sessionId: text, callId: text,
  execution: object({ state: { ...text, const: 'completed' } }),
  qc: object({ status: { ...text, const: 'PASSED' }, readbackPassed: yes }),
} as const

/**
 * Bind checked measurements to the exact bytes given to the atomic publisher.
 * @param path - Workspace-relative artifact path.
 * @param bytes - Primary artifact after semantic readback.
 * @param measurements - Fact name, measured value, unit, definition and readback field.
 * @returns Artifact identity and deterministic v2 evidence.
 */
export function publicationEvidence(path: string, bytes: Buffer,
  measurements: readonly (readonly [string, number | boolean, string, string, string])[]) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const verifiedFacts = measurements.map(([name, value, unit, definition, sourceField]) =>
    ({ name, value, unit, definition, sourceField, formulaVersion: '1' as const, readbackHash: sha256 }))
  return {
    output: { path, sha256, sizeBytes: bytes.length, mediaType: 'application/json' as const },
    receiptVersion: 'gis.receipt.v2' as const, verifiedFacts,
    deliveryCard: verifiedFacts.map((fact) => {
      const unit = typeof fact.value === 'boolean' ? '' : ' ' + fact.unit
      return `${fact.name}=${fact.value}${unit} (${fact.definition})`
    }).join('\n'),
  }
}
