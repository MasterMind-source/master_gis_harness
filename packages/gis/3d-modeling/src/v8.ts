/** Workflow declarations and evidence for independently published local artifacts. */
import { createHash } from 'node:crypto'
import type { ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

/** Reviewed port names and authority for this plugin's tool registrations. */
export const workflowContract = {
  'mesh.clean_triangles': {
    toolName: 'mesh.clean_triangles', contractVersion: '1',
    inputs: [
      { name: 'input', dataType: 'registered-triangle-obj', crsPolicy: 'not_spatial', unitPolicy: 'any_declared', required: true },
    ],
    outputs: [
      { name: 'meshRef', dataType: 'triangle-obj', crsPolicy: 'not_spatial', unitPolicy: 'same_as_input', sameAsInput: 'input' },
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
const integer = { type: 'integer', required: true } as const
const vector = { type: 'array', items: { type: 'number' }, required: true } as const
const boundsSchema = object({ min: vector, max: vector })
const topology = object({ edges: integer, boundaryEdges: integer, nonManifoldEdges: integer, orientationConflicts: integer })

/** Returns checked results and the digest of the primary publication. */
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    schema_id: { ...text, const: 'gis-harness/obj-triangle-cleanup@1.0' }, profile: text,
    reference: object({ coordinateFrame: text, coordinateUnit: text, transformation: { ...text, const: 'none' } }),
    statistics: object({ objectName: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
      inputVertices: integer, outputVertices: integer, mergedVertices: integer, inputFaces: integer, outputFaces: integer,
      removedRepeatedIndexFaces: integer, removedCollinearFaces: integer, beforeNondegenerateEdges: topology,
      afterEdges: topology, maxCoordinateDisplacement: integer }),
    measurementAccuracy: { ...text, const: 'NOT_EVALUATED' }, meshRef: text, summaryRef: text, receiptRef: text, bounds: boundsSchema,
    evidence: evidenceSchema,
  },
} as const satisfies ValueSchemaSpec
