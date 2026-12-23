import { evidenceSchema } from './v8.ts'
import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
export const toolName = 'three_d.convert'
export const formats = ['ply_triangle', 'three_d_model_1'] as const
export const artifacts = ['model.json', 'geometry.bin', 'mapping.json', 'losses.json', 'qc.json', 'receipt.json', 'mesh.ply'] as const
export const sourceParts = artifacts.slice(0, 6)

export const parameters = {
  schema_version: { ...text, const: '1' },
  operation: { ...text, const: 'format' },
  input: {
    type: 'object', additionalProperties: false, required: true,
    properties: {
      dataset_ref: { ...text, description: 'Registered triangle mesh or model package ID.' },
      revision: { ...text, description: 'Registered SHA-256 of the PLY or model.json.' },
      source_format: { ...text, enum: formats },
      frame_ref: { ...text, description: 'Approved model frame ID.' },
    },
  },
  target_format: { ...text, enum: formats },
  loss_policy: { ...text, const: 'reject_loss' },
  max_coordinate_error_m: { ...number, description: 'Maximum Euclidean coordinate discrepancy in metres.' },
  output_dir: { ...text, description: 'Unused directory name under the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

export type ConvertArgs = InferArgs<typeof parameters>

const noLoss = {
  preserved: integer, sidecar_mapped: integer, dropped: { ...integer, const: 0 },
  accepted_codes: { type: 'array', items: { type: 'string' }, required: true },
} as const
const qc = {
  schema: { ...text, const: 'PASS' }, geometry_readback: { ...text, const: 'PASS' },
  coordinate_error_m: number, scientific: { ...text, const: 'UNVERIFIED' },
} as const

export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    evidence: evidenceSchema, schema_version: { ...text, const: '1' }, ok: { type: 'boolean', const: true, required: true },
    call_id: text, session_id: text, operation: { ...text, const: 'format' },
    artifact_ref: text, target_format: { ...text, enum: formats }, model_revision: text,
    counts: {
      type: 'object', additionalProperties: false, required: true,
      properties: { objects: integer, vertices: integer, triangles: integer },
    },
    coordinate_context_ref: text,
    qc: { type: 'object', additionalProperties: false, required: true, properties: qc },
    loss_summary: { type: 'object', additionalProperties: false, required: true, properties: noLoss },
    limitations: { type: 'array', items: { type: 'string' }, required: true },
    receipt_ref: text,
  },
} as const satisfies ValueSchemaSpec

const checksum = z.string().regex(/^[a-f0-9]{64}$/u)
const count = z.number().int().nonnegative()
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'), model_revision: checksum,
    counts: z.strictObject({ objects: z.literal(1), vertices: count.positive(), triangles: count.positive() }),
    qc: z.strictObject({
      schema: z.literal('PASS'), geometry_readback: z.literal('PASS'), scientific: z.literal('UNVERIFIED'),
      coordinate_error_m: z.number().nonnegative(),
    }),
    loss_summary: z.strictObject({
      preserved: count, sidecar_mapped: count, dropped: z.literal(0), accepted_codes: z.array(z.string()).length(0),
    }),
    limitations: z.array(z.string().max(120)).max(6),
    artifacts: z.array(z.strictObject({
      name: z.enum(artifacts), sha256: checksum, bytes: count.positive(),
    })).min(6).max(7),
  }),
  z.strictObject({
    status: z.literal('error'),
    code: z.enum([
      'UNSUPPORTED_FORMAT', 'UNSUPPORTED_SCHEMA', 'UNSUPPORTED_GEOMETRY', 'RESOURCE_REFERENCE_REJECTED',
      'CRS_MISMATCH', 'VERTICAL_REFERENCE_UNKNOWN', 'PRECISION_UNSUPPORTED', 'INPUT_CHANGED',
      'BACKEND_CHANGED', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'QC_FAILED',
    ]),
  }),
])


/** Convert an approved projected-metre elevation grid to a bounded static GLB. */
export const surfaceParameters = {
  dataset_ref: { ...text, description: 'Deployment-registered surface ID.' },
  revision: { ...text, description: 'The approved GeoTIFF file SHA-256.' },
  output_dir: { ...text, description: 'Unused directory name under the Session assets directory.' },
} as const satisfies ParameterSchemaSpec

export type SurfaceArgs = InferArgs<typeof surfaceParameters>

export const surfaceFiles = ['surface.glb', 'receipt.json'] as const
export const surfaceReply = z.strictObject({
  status: z.literal('surface'),
  frameId: z.string().regex(/^LOCAL:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u),
  sourceCrs: z.string().regex(/^EPSG:[1-9][0-9]*$/u),
  originM: z.tuple([z.number(), z.number(), z.number()]),
  scale: z.literal(1),
  vertexCount: count.min(3).max(100000),
  triangleCount: count.min(1).max(100000),
  stride: count.positive(), heightUnitSource: z.enum(['band', 'registered_metre_surface']), coordinateErrorM: z.number().nonnegative(), bytes: count.min(28).max(4194304), sha256: checksum,
  artifacts: z.array(z.strictObject({ name: z.enum(surfaceFiles), sha256: checksum, bytes: count.positive() })).length(2),
})

/** Checked surface geometry and the deployment-declared height reference. */
export const surfaceOutput = {
  type: 'object', additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true, const: true }, call_id: text, session_id: text,
    frameId: text, sourceCrs: text, originM: { type: 'array', items: { type: 'number' }, required: true },
    scale: { ...number, const: 1 }, vertexCount: integer, triangleCount: integer, stride: integer,
    bytes: integer, sha256: text, coordinateErrorM: number, objectId: text, heightReference: text,
    heightUnitSource: { ...text, enum: ['band', 'registered_metre_surface'] },
    artifact_ref: text, receipt_ref: text, sourceSha256: text, evidence: evidenceSchema,
  },
} as const satisfies ValueSchemaSpec
