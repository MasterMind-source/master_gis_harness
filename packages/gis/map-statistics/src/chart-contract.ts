/** Request validation and model-facing parameters for the statistical chart tool. */
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

/** Publication formats supported by the chart worker. */
export const chartFormats = ['png', 'svg', 'pdf'] as const
/** Chart request discriminators used in the worker and receipt. */
export const chartTypes = ['density_scatter', 'time_series', 'box_plot', 'error_distribution', 'feature_importance', 'pdp'] as const
/** Workspace-relative destination shared by the chart and legend tools. */
export const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

/** Maximum number of observations or table rows in a chart. */
export const maxSamples = 10_000
const maxSeries = 8
const maxGroups = 12
const label = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}]+$/u)
const name = label.max(40)
const number = z.number().min(-1e100).max(1e100)
const values = z.array(number).min(1).max(maxSamples)
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).refine(value =>
  !value.startsWith('0000') && Date.parse(value) >= -62_135_596_800_000 && Date.parse(value) <= 253_402_300_799_999)
const bounds = z.strictObject({ lower: number, upper: number }).refine(band => band.lower <= band.upper)
const point = z.strictObject({ date, value: number.nullable(), band: bounds.optional(), climatology: number.optional() })
const series = z.strictObject({
  name, points: z.array(point).min(1).max(maxSamples), trend: z.boolean().optional(),
}).refine(({ points }) => points.some(point => point.value !== null) &&
  points.every((point, i) => !i || Date.parse(points[i - 1]?.date ?? '') < Date.parse(point.date)))
const group = z.strictObject({ name, values })
const breakpoint = z.strictObject({ date, name: name.optional() })
const topK = z.int().min(1).max(30)
const deviation = number.nonnegative()
const importance = z.strictObject({
  name, importance: number, std: deviation.optional(), ci_low: number.optional(), ci_high: number.optional(),
}).refine(({ importance, std, ci_low, ci_high }) => ci_low === undefined && ci_high === undefined ||
  std === undefined && ci_low !== undefined && ci_high !== undefined && ci_low <= importance && importance <= ci_high,
'Provide either std or both confidence bounds bracketing the importance.')

/** Data passed to the renderer after validating either inline or file-backed input. */
export const chartData = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('density_scatter'), x: values.min(2), y: values.min(2) })
    .refine(({ x, y }) => x.length === y.length),
  z.strictObject({
    type: z.literal('time_series'), series: z.array(series).min(1).max(maxSeries),
    breakpoints: z.array(breakpoint).max(8).optional(),
  }).refine(({ series }) => new Set(series.map(line => line.name)).size === series.length &&
    series.reduce((total, line) => total + line.points.length, 0) <= maxSamples),
  z.strictObject({
    type: z.literal('box_plot'), groups: z.array(group).min(1).max(maxGroups),
    jitter: z.boolean().optional(), showMean: z.boolean().optional(),
  }).refine(({ groups }) => new Set(groups.map(group => group.name)).size === groups.length &&
    groups.reduce((total, group) => total + group.values.length, 0) <= maxSamples),
  z.strictObject({ type: z.literal('error_distribution'), residuals: values }),
  z.strictObject({
    type: z.literal('feature_importance'), features: z.array(importance).min(1).max(maxSamples),
    method: name.optional(), top_k: topK.optional(), signed: z.boolean().optional(),
  }).refine(({ features }) => new Set(features.map(feature => feature.name)).size === features.length,
    'Use distinct feature names.'),
  z.strictObject({
    type: z.literal('pdp'), grid_values: values.min(2), average: values, std: z.array(deviation).max(maxSamples).optional(),
    ice_curves: z.array(values).min(1).max(50).optional(), rug_values: values.optional(),
  }).refine(({ grid_values, average, std, ice_curves }) =>
    grid_values.length === average.length && (std === undefined || std.length === grid_values.length) &&
    grid_values.every((value, i) => value > (grid_values[i - 1] ?? -Infinity)) &&
    (ice_curves === undefined ||
      (ice_curves.length + 1) * grid_values.length <= maxSamples && ice_curves.every(curve => curve.length === grid_values.length)),
  'Use an increasing grid and aligned prediction arrays within the sample limit.'),
])

const path = z.string().max(1024).refine(path => /\.(?:json|csv)$/iu.test(path) && !/[\\:\p{Cc}]/u.test(path) &&
  path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'), 'Use a workspace-relative JSON or CSV path.')
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
/** Identity of the original bytes used to build a file-backed chart. */
export const chartSourceArtifact = z.strictObject({ path, sha256, sizeBytes: z.int().positive() })
const source = z.strictObject({
  type: z.enum(chartTypes), path, sha256: sha256.optional(),
  selector: z.array(z.union([z.string().min(1).max(256), z.int().nonnegative()])).max(12).optional(),
  fields: z.record(z.string(), z.string().min(1).max(256)).refine(fields => Object.keys(fields).length <= 20).optional(),
  options: z.strictObject({
    method: name.optional(), top_k: topK.optional(), signed: z.boolean().optional(), trend: z.boolean().optional(),
    jitter: z.boolean().optional(), showMean: z.boolean().optional(),
  }).optional(),
}).refine(source => source.selector === undefined || source.path.toLowerCase().endsWith('.json'), 'Use selectors with JSON artifacts.')

/** Validated workspace path, selector and field aliases for one upstream artifact. */
export type ChartSource = z.output<typeof source>

const common = {
  title: label, xLabel: label, yLabel: label, output: z.string().regex(runPattern),
  formats: z.array(z.enum(chartFormats)).min(1).max(chartFormats.length)
    .refine(formats => new Set(formats).size === formats.length),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
  stagingBytes: z.int().positive().optional(),
}
/** Validated figure parameters accepting either inline observations or one workspace artifact. */
export const chartRequest = z.union([z.strictObject({ ...common, chart: chartData }), z.strictObject({ ...common, source })])

/** Parsed chart parameters with one data source and distinct output formats. */
export type ChartRequest = z.output<typeof chartRequest>

/** Renderer inputs after resolving any upstream artifact. */
export type ChartRenderRequest = z.output<z.ZodObject<typeof common>> & {
  chart: z.output<typeof chartData>
  sourceArtifact?: z.output<typeof chartSourceArtifact>
}

const strings = { type: 'string' } as const
const numbers = { type: 'array', items: { type: 'number' }, required: true } as const
const named = { type: 'string', required: true } as const
const timestamp = { ...named, description: 'ISO calendar date or ISO timestamp with a UTC offset.' } as const

/** Chart parameters projected to the tool registry's JSON Schema subset. */
export const chartParameters = {
  title: { ...named, description: 'Figure title.' },
  xLabel: { ...named, description: 'Horizontal axis label, including units where applicable.' },
  yLabel: { ...named, description: 'Vertical axis label, including units where applicable.' },
  output: { ...named, description: 'A new runs/name in the Session workspace.' },
  formats: {
    type: 'array', items: { type: 'string', enum: chartFormats }, required: true,
    description: 'One or more distinct formats to export.',
  },
  chart: {
    description: `Inline chart data with up to ${maxSamples} observations. Supply chart or source.`,
    oneOf: [
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'density_scatter' },
        x: { ...numbers, description: 'Reference observations on the horizontal axis, at least two.' },
        y: { ...numbers, description: 'Paired observations in the same units and order as x.' },
      } },
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'time_series' },
        series: {
          type: 'array', required: true, description: `One to ${maxSeries} series with distinct names.`,
          items: { type: 'object', additionalProperties: false, properties: {
            name: named, trend: { type: 'boolean', description: 'Overlay a least-squares trend for this series.' },
            points: {
              type: 'array', required: true, description: 'Points in strictly increasing time order.',
              items: { type: 'object', additionalProperties: false, properties: {
                date: timestamp,
                value: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true, description: 'Null leaves a gap.' },
                band: { type: 'object', additionalProperties: false, description: 'Uncertainty or IQR bounds.', properties: {
                  lower: { type: 'number', required: true }, upper: { type: 'number', required: true },
                } },
                climatology: { type: 'number', description: 'Reference climatology for this date, in the same units as value.' },
              } },
            },
          } },
        },
        breakpoints: { type: 'array', description: 'Up to eight vertical markers.', items: {
          type: 'object', additionalProperties: false, properties: { date: timestamp, name: strings },
        } },
      } },
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'box_plot' },
        groups: {
          type: 'array', required: true, description: `One to ${maxGroups} distinct groups in display order.`,
          items: { type: 'object', additionalProperties: false, properties: { name: named, values: numbers } },
        },
        jitter: { type: 'boolean', description: 'Show individual observations with deterministic horizontal jitter.' },
        showMean: { type: 'boolean', description: 'Mark each group mean.' },
      } },
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'error_distribution' },
        residuals: { ...numbers, description: 'Signed residuals, estimate minus reference.' },
      } },
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'feature_importance' },
        features: {
          type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            name: named, importance: { type: 'number', required: true }, std: { type: 'number' },
            ci_low: { type: 'number' }, ci_high: { type: 'number' },
          } },
        },
        method: { type: 'string', description: 'Attribution method, such as permutation, gain or SHAP.' },
        top_k: { type: 'integer', description: 'Show 1 to 30 ranked features. Defaults to at most 20.' },
        signed: { type: 'boolean', description: 'Color by sign and rank by absolute importance.' },
      } },
      { type: 'object', additionalProperties: false, properties: {
        type: { ...named, const: 'pdp' },
        grid_values: { ...numbers, description: 'Strictly increasing feature values, at least two.' },
        average: { ...numbers, description: 'Mean predictions in grid order.' },
        std: { type: 'array', items: { type: 'number' }, description: 'Optional standard deviations in grid order.' },
        ice_curves: { type: 'array', items: { type: 'array', items: { type: 'number' } },
          description: 'Up to 50 individual prediction curves in grid order, within the overall sample limit.' },
        rug_values: { type: 'array', items: { type: 'number' }, description: 'Observed feature values for the distribution rug.' },
      } },
    ],
  },
  source: { type: 'object', additionalProperties: false,
    description: 'Use a workspace JSON or CSV artifact in place of inline chart data.', properties: {
      type: { ...named, enum: chartTypes },
      path: { ...named, description: 'Workspace-relative JSON or CSV path. Limit 8 MiB.' },
      sha256: { type: 'string', description: 'Optional expected lowercase SHA-256 of the source bytes.' },
      selector: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        description: 'For JSON, select an object or rows by ordered keys and zero-based indexes.' },
      fields: { type: 'object', additionalProperties: true,
        description: 'Map canonical data keys to exact source keys or CSV headers. Unmapped fields use canonical names.' },
      options: { type: 'object', additionalProperties: false, properties: {
        method: strings, top_k: { type: 'integer' }, signed: { type: 'boolean' }, trend: { type: 'boolean' },
        jitter: { type: 'boolean' }, showMean: { type: 'boolean' },
      } },
    },
  },
  memoryTierGiB: { type: 'integer', enum: [1, 2, 4], description: 'Optional sandbox memory tier in GiB.' },
  stagingBytes: { type: 'integer', description: 'Optional positive sandbox scratch quota in bytes.' },
} as const satisfies ParameterSchemaSpec
