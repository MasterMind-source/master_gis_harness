/** Workflow declarations and evidence for independently published local artifacts. */
import { createHash } from 'node:crypto'
import type { ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

/** Reviewed port names and authority for this plugin's tool registrations. */
export const workflowContract = {
  'three_d.tiles.validate': {
    toolName: 'three_d.tiles.validate', contractVersion: '1',
    inputs: [
      { name: 'tileset_ref', dataType: 'registered-local-tileset', crsPolicy: 'not_spatial', unitPolicy: 'meter', required: true },
    ],
    outputs: [
      { name: 'artifact_ref', dataType: 'local-tileset-bounds-report', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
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
const nativeFields = { schema_version: { ...text, const: '1' }, ok: { type: 'boolean', required: true, const: true },
  tool: text, call_id: text, session_id: text, profile: text, receipt_ref: text } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const vector = { type: 'array', items: { type: 'number' }, required: true } as const
const boundsSchema = object({ minM: vector, maxM: vector })

/** Returns checked results and the digest of the primary publication. */
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    ...nativeFields, tileset_revision: text, artifact_ref: text, bounds: boundsSchema,
    counts: object({ tiles: integer, contents: integer, vertices: integer, triangles: integer, maxDepth: integer,
      maxBoundsOverrunM: number, bytes: integer }),
    placement: object({ frameId: text, kind: text, unit: text, tileUp: text }),
    qc: object({ closure: text, bounds: text, fullFormatConformance: text, sourceEquivalence: text, measurementAccuracy: text }),
    evidence: evidenceSchema,
  },
} as const satisfies ValueSchemaSpec
