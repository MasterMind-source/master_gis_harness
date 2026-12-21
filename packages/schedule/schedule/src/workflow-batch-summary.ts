/** Terminal, per-key batch reports for Host delivery consumers. */
import { compareWorkflowKeys } from '@deepseek-ai/dsh-gis-agent-planning'
import { redactWorkflowDimensions, redactWorkflowItemKey } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { z } from 'zod'
import { isWorkflowBusinessError, workflowBatchErrorSummary } from './workflow-batch-errors.ts'
import { receiptHash, WorkflowReceiptError, type WorkflowStepReceipt } from './workflow-receipts.ts'
import type { WorkflowFanOutProgress } from './workflow-remote-types.ts'
import type { WorkflowSnapshot } from './workflow-store.ts'

/** Final outcome of a planned composite key or one of its steps. */
export type WorkflowBatchStatus = 'completed' | 'reused' | 'skipped_business_error' | 'failed' | 'aborted'
type BatchError = { code: string; summary: string }
type Output = { path: string; receiptDigest: string }
type Step = { nodeId: string; status: WorkflowBatchStatus; error: BatchError | null; outputs: Output[]; receiptDigest: string | null }

/** One row for a composite key, with the receipts and outputs of its completed steps. */
export interface WorkflowBatchSummaryRow {
  itemKey: string
  dimensions: Record<string, string | number | boolean>
  status: WorkflowBatchStatus
  inputDigest: string
  error: BatchError | null
  outputs: Output[]
  steps: Step[]
}

/** JSON representation of the final table and counts for the current revision. */
export interface WorkflowBatchSummary {
  runId: WorkflowSnapshot['run']['runId']
  workflowId: string
  revision: number
  state: 'completed' | 'failed' | 'cancelled'
  counts: Record<WorkflowBatchStatus | 'total', number>
  rows: WorkflowBatchSummaryRow[]
}

const params = z.object({
  batch: z.object({ sources: z.record(z.string(), z.object({ inputDigest: z.string().regex(/^[a-f0-9]{64}$/u) })) }),
  reused: z.boolean().optional(),
})
const dimensions = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
type SummaryItem = { inputs: Map<string, string>; steps: Step[] }
const order = ['failed', 'aborted', 'skipped_business_error', 'completed', 'reused'] as const

function terminalStatus(state: string, reused: boolean | undefined): WorkflowBatchStatus {
  if (state === 'completed') return reused ? 'reused' : 'completed'
  return state === 'skipped_business_error' || state === 'failed' ? state : 'aborted'
}

function emptyProgress(): WorkflowFanOutProgress {
  return { total: 0, completed: 0, succeeded: 0, reused: 0, skipped: 0, failed: 0, aborted: 0, running: 0, pending: 0 }
}

/** Count checkpoints per step, including downstream work and positional items not yet dispatched.
 * @param snapshot - One read of the current revision.
 * @returns Progress by node, without bindings, item keys or private diagnostics.
 */
export function workflowFanOutProgress(snapshot: WorkflowSnapshot): Map<string, WorkflowFanOutProgress> {
  const { run, samples, nodes } = snapshot
  const terminal = run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled'
  const progress = new Map<string, WorkflowFanOutProgress>()
  for (const { nodeId, state, params } of samples) {
    const counts = progress.get(nodeId) ?? emptyProgress()
    progress.set(nodeId, counts)
    counts.total++
    if (!terminal && (state === 'pending' || state === 'pending_reuse')) counts.pending++
    else if (!terminal && state === 'running') counts.running++
    else {
      const reused = !!params && typeof params === 'object' && !Array.isArray(params) && params.reused === true
      const status = terminalStatus(state, reused)
      if (status === 'completed' || status === 'reused') counts.completed++
      counts[status === 'completed' ? 'succeeded' : status === 'skipped_business_error' ? 'skipped' : status]++
    }
  }

  // Keyed rows are seeded at creation. Positional rows appear only when claimed.
  const authored = new Map(run.workflow.nodes.map(node => [node.nodeId, node]))
  const outgoing = Map.groupBy(run.workflow.edges, edge => edge.fromNodeId)
  const checkpoints = new Map(nodes.map(node => [node.nodeId, node]))
  for (const { fromNodeId, fromPort, toNodeId, toPort } of run.workflow.edges) {
    const fan = authored.get(toNodeId)
    if (fan?.kind !== 'fan_out' || fan.enabled === false || toPort !== 'input') continue
    const source = authored.get(fromNodeId)
    if (source?.kind === 'input' && source.params.batch) continue
    const parent = checkpoints.get(fromNodeId)
    const items = parent?.verified ? parent.outputs[fromPort] :
      source?.kind === 'input' ? source.params.value ?? source.params.items : undefined
    if (!Array.isArray(items)) continue
    const scope = new Set([toNodeId])
    for (const id of scope) {
      const counts = progress.get(id) ?? emptyProgress()
      const remaining = Math.max(0, items.length - counts.total)
      counts[terminal ? 'aborted' : 'pending'] += remaining
      counts.total += remaining
      progress.set(id, counts)
      for (const edge of outgoing.get(id) ?? []) {
        if (progress.has(edge.toNodeId) && authored.get(edge.toNodeId)?.kind !== 'fan_out') scope.add(edge.toNodeId)
      }
    }
  }
  return progress
}

function portableRow(row: WorkflowBatchSummaryRow): WorkflowBatchSummaryRow {
  return { ...row, itemKey: redactWorkflowItemKey(row.itemKey), dimensions: redactWorkflowDimensions(row.dimensions) }
}

/** Aggregate terminal sample checkpoints by composite key for the selected revision.
 * @param run - Terminal run metadata read with the sample checkpoints.
 * @param samples - Current revision's planned sample checkpoints.
 * @param receiptFor - Lookup and verify a completed sample receipt in the same read transaction.
 * @returns Per-key report including completed artifacts and samples that never dispatched.
 */
export function buildWorkflowBatchSummary(run: Pick<WorkflowSnapshot['run'], 'runId' | 'workflowId' | 'revision' | 'error'> &
  { state: WorkflowBatchSummary['state'] }, samples: WorkflowSnapshot['samples'],
receiptFor: (nodeId: string, itemKey: string) => WorkflowStepReceipt | undefined): WorkflowBatchSummary {
  const { runId, workflowId, revision, state } = run
  const byKey = new Map<string, SummaryItem>()
  for (const sample of samples) {
    const { batch, reused } = params.parse(sample.params)
    const { itemKey, nodeId } = sample
    const row: SummaryItem = byKey.get(itemKey) ?? { inputs: new Map(), steps: [] }
    for (const [source, { inputDigest }] of Object.entries(batch.sources)) {
      const existing = row.inputs.get(source)
      if (existing !== undefined && existing !== inputDigest) throw new WorkflowReceiptError()
      row.inputs.set(source, inputDigest)
    }
    const receipt = sample.state === 'completed' ? receiptFor(nodeId, itemKey) : undefined
    const sourceDigests = Object.fromEntries(Object.entries(batch.sources).map(([source, entry]) => [source, entry.inputDigest]))
    const digests = Object.values(sourceDigests)
    const expected = digests.length === 1 ? digests[0] : receiptHash(sourceDigests)
    if (sample.state === 'completed' && (!receipt || sample.inputDigest !== expected ||
      receipt.metadata.batchInputDigest !== sample.inputDigest || receipt.metadata.outputsDigest !== receiptHash(sample.outputs) ||
      receipt.metadata.verifiedFactsDigest !== receiptHash(sample.verifiedFacts))) throw new WorkflowReceiptError()
    const status = terminalStatus(sample.state, reused)
    const code = sample.error?.code ?? (status === 'aborted' ? run.error?.code ?? 'NOT_DISPATCHED' : undefined)
    if (status === 'skipped_business_error' && (code === undefined || !isWorkflowBusinessError(code))) {
      throw new WorkflowReceiptError()
    }
    const error = code ? { code, summary: workflowBatchErrorSummary(code) } : null
    const outputs = receipt?.outputArtifacts.map(({ path }) => ({ path, receiptDigest: receipt.receiptDigest })) ?? []
    row.steps.push({ nodeId, status, error, outputs, receiptDigest: receipt?.receiptDigest ?? null })
    byKey.set(itemKey, row)
  }
  const counts: WorkflowBatchSummary['counts'] = {
    total: byKey.size, completed: 0, reused: 0, skipped_business_error: 0, failed: 0, aborted: 0,
  }
  const rows: WorkflowBatchSummaryRow[] = [...byKey.keys()].sort(compareWorkflowKeys).map((itemKey) => {
    const row = byKey.get(itemKey)
    if (!row) throw new WorkflowReceiptError()
    const { steps, inputs } = row
    const representative = order.map(status => steps.find(step => step.status === status)).find(step => step !== undefined)
    if (!representative) throw new WorkflowReceiptError()
    counts[representative.status]++
    const inputDigest = inputs.size === 1 ? inputs.values().next().value : receiptHash(Object.fromEntries(inputs))
    if (inputDigest === undefined) throw new WorkflowReceiptError()
    return portableRow({ itemKey, dimensions: dimensions.parse(JSON.parse(itemKey)), status: representative.status, inputDigest,
      error: representative.error, outputs: steps.flatMap(step => step.outputs), steps })
  })
  return { runId, workflowId, revision, state, counts, rows }
}

/** Render the full terminal report as indented JSON for delivery.
 * @param report - Terminal table returned by the Host.
 * @returns UTF-8 JSON text with credential dimensions masked and a trailing newline.
 */
export function workflowBatchSummaryJson(report: WorkflowBatchSummary): string {
  return JSON.stringify({ ...report, rows: report.rows.map(portableRow) }, null, 2) + '\n'
}

/** Render the terminal report with one CSV record per composite key and a totals record.
 * @param report - Terminal table returned by the Host.
 * @returns CSV text with masked credential dimensions and CRLF records. Object and array cells use JSON.
 */
export function workflowBatchSummaryCsv(report: WorkflowBatchSummary): string {
  const { runId, workflowId, revision, state, counts, rows } = report
  const header = ['rowType', 'runId', 'workflowId', 'revision', 'runState', 'itemKey', 'dimensions',
    'status', 'inputDigest', 'errorCode', 'errorSummary', 'outputs', 'steps', 'counts']
  const run = [runId, workflowId, revision, state]
  const body = rows.map(portableRow).map(row => ['sample', ...run, row.itemKey, JSON.stringify(row.dimensions), row.status, row.inputDigest,
    row.error?.code ?? '', row.error?.summary ?? '', JSON.stringify(row.outputs), JSON.stringify(row.steps), ''])
  const total = ['totals', ...run, '', '', '', '', '', '', '', '', JSON.stringify(counts)]
  return [header, ...body, total].map(row => row.map(value => '"' + String(value).replaceAll('"', '""') + '"').join(',')).join('\r\n') +
    '\r\n'
}
