/** Workflow declarations and evidence for independently published local artifacts. */
import { createHash } from 'node:crypto'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

/** Reviewed port names and authority for this plugin's tool registrations. */
export const workflowContract = {
  'three_d.analyze': {
    toolName: 'three_d.analyze', contractVersion: '1',
    inputs: [
      { name: 'model_a', dataType: 'registered-point-z', crsPolicy: 'not_spatial', unitPolicy: 'meter', required: true },
      { name: 'model_b', dataType: 'registered-point-z', crsPolicy: 'not_spatial', unitPolicy: 'meter', required: true },
    ],
    outputs: [
      { name: 'output_artifact_ref', dataType: 'point-distance-report', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
    ],
    sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'pointcloud_3d', idempotent: false,
  },
} as const

const text = { type: 'string', required: true } as const
const object = <const P extends ParameterSchemaSpec>(properties: P) =>
  ({ type: 'object', required: true, additionalProperties: false, properties }) as const

/** Additive evidence in native tool results and versioned fields in durable receipts. */
export const evidenceSchema = object({
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  output: object({ path: text, sha256: text, sizeBytes: { type: 'integer', required: true } }),
  verifiedFacts: {
    type: 'array', required: true,
    items: { type: 'object', additionalProperties: false, properties: {
      name: text, value: { type: 'number', required: true }, unit: text, definition: text,
      formulaVersion: { ...text, const: '1' }, sourceField: text, readbackHash: text,
    } },
  },
  deliveryCard: text,
})

/**
 * Describe measurements from validated artifact bytes before their atomic publication.
 * @param path - Workspace-relative primary artifact reference.
 * @param bytes - The exact bytes handed to the publisher.
 * @param measurements - Name, measured value, unit, definition and field in the checked readback.
 * @returns Deterministic facts tied to the published byte digest.
 */
export function receiptEvidence(path: string, bytes: Buffer,
  measurements: readonly (readonly [string, number, string, string, string])[]) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const verifiedFacts = measurements.map(([name, value, unit, definition, sourceField]) =>
    ({ name, value, unit, definition, sourceField, formulaVersion: '1' as const, readbackHash: sha256 }))
  return {
    receiptVersion: 'gis.receipt.v2' as const, output: { path, sha256, sizeBytes: bytes.length }, verifiedFacts,
    deliveryCard: verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n'),
  }
}

/**
 * Check the native point distance against differences of exact input coordinates.
 * @param a - Left XYZ coordinate in integer nanometres.
 * @param b - Right XYZ coordinate in integer nanometres.
 * @param measured - SFCGAL Euclidean point distance in metres.
 * @param tolerance - User's upper bound on the discrepancy in metres.
 * @returns Signed displacement and residual, or undefined if the native distance disagrees.
 */
export function checkDistance(a: readonly [bigint, bigint, bigint], b: readonly [bigint, bigint, bigint],
  measured: number, tolerance: number) {
  const dx = Number(b[0] - a[0])
  const dy = Number(b[1] - a[1])
  const dz = Number(b[2] - a[2])
  const control = Math.hypot(dx, dy, dz) / 1e9
  const error = Math.abs(measured - control)
  const allowed = Math.min(tolerance, Math.max(1e-15, control * Number.EPSILON * 4))
  if (!Number.isFinite(error) || error > allowed || (control === 0 && measured !== 0)) return
  return {
    displacement: { delta_x_m: dx / 1e9, delta_y_m: dy / 1e9, delta_z_m: dz / 1e9, horizontal_m: Math.hypot(dx, dy) / 1e9 },
    error, allowed,
  }
}
