/** Request validation and model-facing parameters for the statistical chart tool. */
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

/** Publication formats supported by the chart worker. */
export const chartFormats = ['png', 'svg', 'pdf'] as const
/** Chart request discriminators used in the worker and receipt. */
export const chartTypes = ['density_scatter', 'time_series', 'box_plot', 'error_distribution'] as const
/** Workspace-relative destination shared by the chart and legend tools. */
export const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

const maxSamples = 10_000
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

const chart = z.discriminatedUnion('type', [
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
])

/** Validated inline observations, common figure labels, destination and optional sandbox allowances. */
export const chartRequest = z.strictObject({
  chart, title: label, xLabel: label, yLabel: label, output: z.string().regex(runPattern),
  formats: z.array(z.enum(chartFormats)).min(1).max(chartFormats.length)
    .refine(formats => new Set(formats).size === formats.length),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
  stagingBytes: z.int().positive().optional(),
})

/** Parsed chart parameters with bounded observations and distinct output formats. */
export type ChartRequest = z.output<typeof chartRequest>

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
    required: true, description: `Chart data with up to ${maxSamples} observations in total.`,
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
    ],
  },
  memoryTierGiB: { type: 'integer', enum: [1, 2, 4], description: 'Optional sandbox memory tier in GiB.' },
  stagingBytes: { type: 'integer', description: 'Optional positive sandbox scratch quota in bytes.' },
} as const satisfies ParameterSchemaSpec
