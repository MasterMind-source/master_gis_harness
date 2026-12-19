import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

import { recipeFields } from './recipes.ts'

export const pluginId = 'gis-ext-opendronemap'
export const toolName = 'ext.opendronemap.inspect_dataset'
const text = { type: 'string', required: true } as const
export const parameters = {
  ...recipeFields,
  dataset_ref: { ...text, description: 'Operator-approved JPEG dataset ID for this Session workspace.' },
  output_name: { ...text, description: 'Unused name in the authorized Session runs directory.' },
  expected_inputs: {
    type: 'array',
    description: 'Optional complete set of screened JPEG paths and lowercase SHA-256 digests to match against the approved dataset. Order does not matter.',
    items: { type: 'object', additionalProperties: false, properties: { path: text, sha256: text } },
  },
} as const satisfies ParameterSchemaSpec
export type InspectRequest = InferArgs<typeof parameters>

export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    schema_id: { ...text, const: 'gis-harness/odm-dataset-result@1.0' },
    status: { ...text, const: 'SUCCEEDED' },
    call_id: text, session_id: text, dataset_ref: text,
    operation: { ...text, const: 'dataset' },
    odm_version: text,
    image_count: { type: 'number', required: true },
    total_pixels: { type: 'number', required: true },
    dataset_artifact_ref: text, receipt_ref: text, scientific_validation: { ...text, const: 'UNVERIFIED' },
  },
} as const satisfies ValueSchemaSpec
