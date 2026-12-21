/** Pure aggregation of keyed workflow checkpoints for inline chart and comparison outputs. */
import { z } from 'zod'
import { compareWorkflowKeys } from './workflow-batch.ts'
import { workflowReduceBusinessCode, type WorkflowReduceParams } from './workflow-contracts.ts'

// The inline box_plot accepts at most 10,000 observations in [-1e100, 1e100].
const maxChartValues = 10_000
const number = z.number().min(-1e100).max(1e100)
const itemKey = z.string().min(1).refine(key => key.isWellFormed())
const coverage = { sampled: z.boolean().optional(), truncated: z.boolean().optional() }
const reduceInput = z.strictObject({
  ...coverage,
  completed: z.array(z.strictObject({ itemKey, value: z.unknown(), ...coverage })).readonly(),
  skipped: z.array(z.strictObject({ itemKey, code: workflowReduceBusinessCode })).readonly(),
})

/** Verified parent checkpoints and classified skips. Coverage flags describe the upstream data. */
export type WorkflowReduceInput = z.input<typeof reduceInput>

type Coverage = { sampled: boolean; truncated: boolean }
type CompletedRow = Coverage & { itemKey: string; status: 'completed'; value: number }
type SkippedRow = { itemKey: string; status: 'skipped'; code: z.output<typeof workflowReduceBusinessCode> }

/** Inline reduce output ports. An approved all-skipped result has no chart data. */
export type WorkflowReduceResult = {
  chart: { type: 'box_plot'; groups: [{ name: 'Values'; values: number[] }] } | null
  summary: Coverage & Pick<WorkflowReduceParams, 'strategy' | 'strategyVersion' | 'valueField'> & {
    completedCount: number
    skippedCount: number
    chartTruncated: boolean
    min: number | null
    max: number | null
    mean: number | null
    /** Version 2 also reports the median. */
    median?: number | null
  }
  table: Coverage & { rows: (CompletedRow | SkippedRow)[] }
}

/** Aggregation refused before emitting any results. */
export class WorkflowReduceError extends Error {
  /** @param code - Machine-readable reason aggregation stopped. */
  constructor(readonly code: 'INVALID_REDUCE_INPUT' | 'UNAPPROVED_REDUCE_SKIP' | 'ALL_REDUCE_ITEMS_SKIPPED') {
    super(code)
    this.name = 'WorkflowReduceError'
  }
}

function statistic(value: unknown, field: string | undefined): number {
  const raw = field === undefined ? value
    : value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, field)
      ? (value as Record<string, unknown>)[field] : undefined
  const parsed = number.safeParse(raw)
  if (!parsed.success) throw new WorkflowReduceError('INVALID_REDUCE_INPUT')
  return parsed.data === 0 ? 0 : parsed.data
}

function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]
  return lower === undefined || upper === undefined ? null : (lower + upper) / 2
}

/**
 * Reduce a complete set of verified keyed checkpoints in canonical key order.
 * @param params - Strategy and skip policy from the approved reduce node.
 * @param input - Decoded checkpoint values and skip records. The caller verifies receipt identity and key coverage.
 * @returns Inline chart data, statistics and a keyed table. The chart uses the first 10,000 completed keys.
 * @throws WorkflowReduceError if checkpoints are invalid, skips are unapproved, or the policy refuses all-skipped data.
 */
export function reduceWorkflowItems(params: WorkflowReduceParams, input: unknown): WorkflowReduceResult {
  const parsed = reduceInput.safeParse(input)
  if (!parsed.success) throw new WorkflowReduceError('INVALID_REDUCE_INPUT')
  const { completed, skipped } = parsed.data
  const total = completed.length + skipped.length
  if (total === 0 || new Set([...completed, ...skipped].map(row => row.itemKey)).size !== total) {
    throw new WorkflowReduceError('INVALID_REDUCE_INPUT')
  }
  const { strategy, strategyVersion, skipPolicy, valueField } = params
  if (skipped.some(row => !skipPolicy.skipBusinessErrors.includes(row.code))) {
    throw new WorkflowReduceError('UNAPPROVED_REDUCE_SKIP')
  }
  if (!completed.length && !skipPolicy.allowAllSkipped) throw new WorkflowReduceError('ALL_REDUCE_ITEMS_SKIPPED')

  const observations: CompletedRow[] = completed.map(row => ({
    itemKey: row.itemKey, status: 'completed', value: statistic(row.value, valueField),
    sampled: row.sampled === true, truncated: row.truncated === true,
  }))
  const rows: WorkflowReduceResult['table']['rows'] = [
    ...observations, ...skipped.map((row): SkippedRow => ({ ...row, status: 'skipped' })),
  ]
  rows.sort((a, b) => compareWorkflowKeys(a.itemKey, b.itemKey))
  const values = rows.flatMap(row => row.status === 'completed' ? [row.value] : [])
  let min = Infinity
  let max = -Infinity
  let sum = 0
  for (const value of values) {
    min = Math.min(min, value)
    max = Math.max(max, value)
    sum += value
  }
  const sampled = parsed.data.sampled === true || observations.some(row => row.sampled)
  const truncated = parsed.data.truncated === true || observations.some(row => row.truncated)
  const completedCount = values.length
  return {
    chart: completedCount ? { type: 'box_plot', groups: [{ name: 'Values', values: values.slice(0, maxChartValues) }] } : null,
    summary: {
      strategy, strategyVersion, ...(valueField !== undefined && { valueField }), sampled, truncated, completedCount,
      skippedCount: skipped.length, chartTruncated: completedCount > maxChartValues,
      min: completedCount ? min : null, max: completedCount ? max : null, mean: completedCount ? sum / completedCount : null,
      ...(strategyVersion === 2 && { median: median(values) }),
    },
    table: { sampled, truncated, rows },
  }
}
