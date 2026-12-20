import { evidenceSchema } from './v8.ts'
import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

export const toolName = 'three_d.analyze'
export const pluginId = 'gis-3d-analysis'
export const capability = 'three_d.measure.distance.v1'
export const limitations = [
  'One registered Point Z per input in the same local metric frame.',
  'The result measures model coordinates. Survey accuracy is unverified.',
] as const

const text = { type: 'string', required: true } as const
const point = {
  type: 'object', required: true, additionalProperties: false,
  properties: {
    dataset_ref: { ...text, description: 'Approved single-point WKT dataset ID.' },
    revision: { ...text, description: 'SHA-256 of the approved WKT bytes.' },
    object_ids: { type: 'array', items: { type: 'string' }, required: true, description: 'Exactly one registered object ID.' },
  },
} as const

export const parameters = {
  schema_version: { ...text, const: '1' },
  operation: { ...text, const: 'distance_3d' },
  model_a: point,
  model_b: point,
  tolerance_m: { type: 'number', required: true, description: 'Numerical consistency budget in metres, from 1e-9 to 1e-3.' },
  output_dir: { ...text, description: 'Unused directory name under the authorized Session runs directory.' },
} as const satisfies ParameterSchemaSpec

export type AnalyzeArgs = InferArgs<typeof parameters>

export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    evidence: evidenceSchema, schema_version: { ...text, const: '1' }, ok: { type: 'boolean', required: true, const: true },
    operation: { ...text, const: 'distance_3d' }, session_id: text, call_id: text,
    output_artifact_ref: text, receipt_ref: text,
    result: { type: 'object', required: true, additionalProperties: false,
      properties: { distance_m: { type: 'number', required: true } } },
    displacement: { type: 'object', required: true, additionalProperties: false, properties: {
      delta_x_m: { type: 'number', required: true }, delta_y_m: { type: 'number', required: true },
      delta_z_m: { type: 'number', required: true }, horizontal_m: { type: 'number', required: true },
    } },
    qc: { type: 'object', required: true, additionalProperties: false,
      properties: { structural: { ...text, const: 'PASS' }, numerical: { ...text, const: 'PASS' },
        scientific: { ...text, const: 'UNVERIFIED' } } },
    limitations: { type: 'array', items: { type: 'string' }, required: true },
  },
} as const satisfies ValueSchemaSpec
