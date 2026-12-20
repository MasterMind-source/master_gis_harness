/** Model-visible OLS, sample preparation and raster validation schemas. @module */
import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { decodedInput, decodedSourcesSpec } from './decoded-source.ts'
import { profileFields } from './profiles.ts'

export const pluginId = 'gis-stat-regression'
export const toolName = 'spatial.regression.fit'
const text = { type: 'string', required: true } as const
const file = {
  type: 'object', required: true, additionalProperties: false,
  properties: { ref: { ...text, description: 'Authorized workspace-relative JSON file.' }, sha256: text },
} as const
export const parameters = {
  ...profileFields,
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

/** Raster tool names are available together with the GDAL worker. */
export const prepareName = 'spatial.regression.prepare_from_samples'
/** Independent holdout evaluation against a delivered raster. */
export const validateName = 'spatial.regression.validate'

const samples = { ...file, description: 'SHA-256 pinned raster-samples/1 JSON under assets/ with measured Chl-a and bands 3 and 4.' }
/** Prepare one numeric B4/B3 predictor in a new assets directory. */
export const prepareParameters = {
  ...profileFields,
  samples,
  output_name: { ...text, description: 'Unused directory name under assets/ for the three fit inputs.' },
} as const satisfies ParameterSchemaSpec
/** Evaluate the fitted equation and single-band prediction on the same grid. */
export const validateParameters = {
  ...profileFields,
  samples,
  manifest: { ...file, description: 'SHA-256 pinned runs/<fit>/manifest.json from the prepared training fit.' },
  prediction: {
    ...decodedInput, description: 'Final GeoTIFF path under assets/, legacy pinned reference, or GeoTIFF decode reference.',
    oneOf: [...decodedInput.oneOf, {
      type: 'object', additionalProperties: false,
      properties: { ref: { ...text, description: 'Workspace-relative .tif or .tiff path.' }, sha256: text },
    }],
  },
  output_name: parameters.output_name,
} as const satisfies ParameterSchemaSpec

const counts = { n: output.properties.n, receipt_ref: text, receipt_sha256: text,
  scientific_validation: output.properties.scientific_validation }
/** Prepared inputs with file hashes and the complete fit declaration. */
export const preparedOutput = {
  type: 'object', additionalProperties: false,
  properties: { ...counts, schema_id: { ...text, const: 'regression-prepared/1' },
    data: file, encoding: file, assumptions: parameters.assumptions },
} as const satisfies ValueSchemaSpec
/** Only the metrics and artifact references enter model history. */
export const validationOutput = {
  type: 'object', additionalProperties: false,
  properties: { ...counts, schema_id: { ...text, const: 'regression-validation/1' },
    decodedSources: decodedSourcesSpec,
    R2_corr: counts.n, R2_1to1: counts.n, RMSE: counts.n, MAE: counts.n, max_abs_difference: counts.n,
    unit: text, residuals: { ...file, properties: { ...file.properties, bytes: counts.n } } },
} as const satisfies ValueSchemaSpec

/** Training sample conversion request. */
export type PrepareRequest = InferArgs<typeof prepareParameters>
/** Artifact-backed holdout request. */
export type ValidateRequest = InferArgs<typeof validateParameters>
