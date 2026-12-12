import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

export const pluginId = 'gis-stat-regression'
export const toolName = 'spatial.regression.fit'
const text = { type: 'string', required: true } as const
const file = {
  type: 'object', required: true, additionalProperties: false,
  properties: { ref: { ...text, description: 'Authorized workspace-relative JSON file.' }, sha256: text },
} as const
export const parameters = {
  model: { ...text, const: 'ols_hc3', description: 'Ordinary least squares with HC3 covariance.' },
  data: file,
  assumptions: {
    type: 'object', required: true, additionalProperties: false,
    properties: {
      sampling: { ...text, enum: ['independent_cross_section', 'unknown', 'repeated_or_clustered'] },
      innovation: { ...text, enum: ['independent_homoskedastic', 'independent_heteroskedastic',
        'independent_homoskedastic_gaussian', 'spatial_or_temporal', 'unknown'] },
      exogeneity: { ...text, enum: ['asserted', 'unknown'] },
      mean_specification: { ...text, enum: ['predeclared_linear', 'unknown'] },
      evidence: file,
    },
  },
  alpha: { type: 'number', required: true, description: 'Two-sided test level strictly between 0 and 1.' },
  multiple_testing: { ...text, const: 'holm_all_parameters' },
  output_name: { ...text, description: 'Unused name in the authorized Session runs directory.' },
} as const satisfies ParameterSchemaSpec
export type FitRequest = InferArgs<typeof parameters>
export type FileRef = FitRequest['data']

export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    schema_id: { ...text, const: 'regression-result/1' },
    status: { ...text, const: 'completed' },
    model: { ...text, const: 'ols_hc3' },
    call_id: text,
    session_id: text,
    n: { type: 'number', required: true },
    p: { type: 'number', required: true },
    ols_r2: { type: 'number', required: true },
    inference_eligible: { type: 'boolean', required: true },
    fit_ref: text,
    receipt_ref: text,
    scientific_validation: { ...text, const: 'UNVERIFIED' },
  },
} as const satisfies ValueSchemaSpec
