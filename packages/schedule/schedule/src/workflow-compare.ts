/** Projection and portable exports of digest-verified measurements from current checkpoints. */
import { isDeepStrictEqual } from 'node:util'
import { exportWorkflowCsv } from '@deepseek-ai/dsh-gis-agent-planning'
import { redactWorkflowFields, redactWorkflowText as publicText } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { z } from 'zod'
import { reductionMetric, WorkflowReceiptError, type WorkflowStepReceipt } from './workflow-receipts.ts'
import type {
  WorkflowComparison, WorkflowComparisonCell as Cell, WorkflowComparisonMetric as Metric,
  WorkflowComparisonObservation as Observation, WorkflowComparisonRow as Row,
} from './workflow-remote-types.ts'

export type { WorkflowComparison } from './workflow-remote-types.ts'

const label = z.string().refine(value => value.trim().length > 0 && value.isWellFormed())
const dimensions = z.object({ dataset: label, split: label })
const fact = z.object({
  name: label, definition: label, unit: label, formulaVersion: label, sourceField: label,
  value: z.union([z.number(), z.boolean()]), readbackHash: z.string().regex(/^[a-f0-9]{64}$/u),
  sources: z.array(z.enum(['value', 'content'])).min(1),
})
const facts = z.array(z.looseObject({}))

function parseFacts(json: string): z.output<typeof facts> {
  try {
    return facts.parse(JSON.parse(json))
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) throw new WorkflowReceiptError(error)
    throw error
  }
}

type Checkpoint = { step: WorkflowStepReceipt; facts: z.output<typeof facts> }

function reductionDimensions(step: WorkflowStepReceipt, current: Map<string, Checkpoint>): z.output<typeof dimensions> | undefined {
  const reduce = step.metadata.reduce
  if (!reduce?.parentMetric) return
  const { parentMetric, fromPort, params, parentNodeId } = reduce
  let scope: z.output<typeof dimensions> | undefined
  const inputs: { value: number; facts: Checkpoint['facts'] }[] = []
  for (const row of reduce.outputs.table.rows) {
    const { itemKey } = row
    if (row.status === 'completed') {
      const digest = step.upstreamReceiptDigests[inputs.length]
      const parent = digest && current.get(digest)
      if (!parent || parent.step.stepId !== parentNodeId || parent.step.itemKey !== itemKey) return
      inputs.push({ value: row.value, facts: parent.facts })
    }
    if (!itemKey.startsWith('{')) return
    let key: unknown
    try {
      key = JSON.parse(itemKey)
    } catch (error) {
      if (error instanceof SyntaxError) throw new WorkflowReceiptError(error)
      throw error
    }
    const explicit = dimensions.safeParse(key)
    if (!explicit.success || (scope && (scope.dataset !== explicit.data.dataset || scope.split !== explicit.data.split))) return
    scope = explicit.data
  }
  if (!scope || inputs.length !== step.upstreamReceiptDigests.length ||
    !isDeepStrictEqual(reductionMetric(params.valueField ?? fromPort, inputs), parentMetric)) return
  if (parentMetric.dataset !== undefined &&
    (parentMetric.dataset !== scope.dataset || parentMetric.split !== scope.split)) return
  return scope
}

function publicObservation(observation: Observation): Observation {
  const { nodeId, itemKey, sourceField } = observation
  const portableKey = redactWorkflowFields({ itemKey }).itemKey
  return { ...observation, nodeId: publicText(nodeId), itemKey: publicText(typeof portableKey === 'string' ? portableKey : ''),
    sourceField: publicText(sourceField) }
}

/** Assemble a table from checkpoints whose receipt, outputs and facts digest the store has already checked.
 * @param runs - Requested runs in baseline-first order, with their current checkpoints and facts JSON.
 * @returns Redacted, JSON-only groups. Reductions require a shared parent metric and homogeneous dataset and split keys.
 * @throws WorkflowReceiptError if a checkpoint's purported scoped facts are malformed.
 */
export function buildWorkflowComparison(runs: readonly {
  runId: string
  checkpoints: readonly { step: WorkflowStepReceipt; facts: string }[]
}[]): WorkflowComparison {
  const groups = new Map<string, { metric: Metric; observations: Map<string, Observation[]> }>()
  const counts = new Map<string, number>()
  for (const { runId, checkpoints } of runs) {
    const current = new Map(checkpoints.map(({ step, facts }) => [step.receiptDigest, { step, facts: parseFacts(facts) }]))
    for (const { step, facts } of current.values()) {
      const reduce = step.metadata.reduce
      const aggregateScope = reduce && reductionDimensions(step, current)
      for (const raw of facts) {
        if (reduce ? !aggregateScope : !Object.hasOwn(raw, 'dataset') && !Object.hasOwn(raw, 'split')) continue
        const scope = dimensions.safeParse(aggregateScope ?? raw)
        const parsed = fact.safeParse(raw)
        if (!scope.success || !parsed.success) throw new WorkflowReceiptError()
        const { name: metric, definition, unit, formulaVersion, value, sourceField, readbackHash } = parsed.data
        const identity = { ...scope.data, metric, definition, unit, formulaVersion }
        const parent = reduce?.parentMetric
        const key = JSON.stringify([identity, parent && [parent.name, parent.definition, parent.unit, parent.formulaVersion]])
        let group = groups.get(key)
        if (!group) {
          group = { metric: identity, observations: new Map() }
          groups.set(key, group)
          counts.set(metric, (counts.get(metric) ?? 0) + 1)
        }
        const observations = group.observations.get(runId) ?? []
        observations.push({
          nodeId: step.stepId, itemKey: step.itemKey, receiptDigest: step.receiptDigest, value, sourceField, readbackHash,
        })
        group.observations.set(runId, observations)
      }
    }
  }
  const runIds = runs.map(({ runId }) => runId)
  const rows = [...groups.values()].map(({ metric, observations }, index): Row => {
    const cells = runIds.map((runId): Cell => ({
      runId, observations: (observations.get(runId) ?? []).map(publicObservation), delta: null,
    }))
    const baseline = cells[0]
    const before = baseline?.observations[0]?.value
    if (baseline?.observations.length === 1 && typeof before === 'number') {
      for (const cell of cells.slice(1)) {
        const after = cell.observations[0]?.value
        if (cell.observations.length !== 1 || typeof after !== 'number') continue
        const delta = after - before
        if (Number.isFinite(delta)) cell.delta = delta
      }
    }
    const { dataset, split, definition, unit, formulaVersion } = metric
    return { group: index + 1, dataset: publicText(dataset), split: publicText(split), metric: publicText(metric.metric),
      definition: publicText(definition), unit: publicText(unit), formulaVersion: publicText(formulaVersion),
      incompatible: (counts.get(metric.metric) ?? 0) > 1, cells }
  })
  return { runIds, rows }
}

/** Serialize the redacted comparison as JSON.
 * @param report - Portable table returned by the workflow store.
 * @returns Indented JSON with a trailing newline.
 */
export function workflowComparisonJson(report: WorkflowComparison): string {
  return JSON.stringify(report, null, 2) + '\n'
}

/** Serialize the redacted comparison as a spreadsheet-safe CSV.
 * @param report - Portable table returned by the workflow store.
 * @returns One record per observation, with blank records for missing runs and literalized formula-like cells.
 */
export function workflowComparisonCsv(report: WorkflowComparison): string {
  const header = ['group', 'dataset', 'split', 'metric', 'definition', 'unit', 'formulaVersion', 'incompatible',
    'runId', 'value', 'delta', 'nodeId', 'itemKey', 'sourceField', 'readbackHash', 'receiptDigest']
  const rows = report.rows.flatMap(({ group, dataset, split, metric, definition, unit, formulaVersion, incompatible, cells }) =>
    cells.flatMap(({ runId, observations, delta }) => {
      const prefix = [group, dataset, split, metric, definition, unit, formulaVersion, String(incompatible), runId]
      if (!observations.length) return [[...prefix, '', '', '', '', '', '', '']]
      return observations.map(({ value, nodeId, itemKey, sourceField, readbackHash, receiptDigest }) =>
        [...prefix, String(value), delta ?? '', nodeId, itemKey, sourceField, readbackHash, receiptDigest])
    }))
  return exportWorkflowCsv([header, ...rows])
}
