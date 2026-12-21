/** Sample identity and rendered destinations for a table-driven DAG. */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { workflowReduceBusinessCode, type CompiledWorkflowBatch, type CompiledWorkflowNode, type CompiledWorkflowSample,
  type WorkflowNodeResult, type WorkflowReduceInput } from '@deepseek-ai/dsh-gis-agent-planning'
import {
  checkpointPorts, readReceipt, receiptHash, reductionDigest, reductionMetric, WorkflowReceiptError, type WorkflowStepReceipt,
} from './workflow-receipts.ts'
import { WorkflowRunError } from './workflow-run-error.ts'
import type { WorkflowRunId } from './workflow-store.ts'

/** One collection, indexed by its compiled key. */
export type IndexedBatch = {
  nodeId: string
  sourceFingerprint: string
  slots: CompiledWorkflowBatch['slots']
  samples: ReadonlyMap<string, CompiledWorkflowSample>
}

/** Source data and aggregate compile-time input identity for one keyed task. */
export type BatchSample = {
  inputDigest: string
  sources: Record<string, CompiledWorkflowSample & Pick<CompiledWorkflowBatch, 'slots'>>
}

/** Index a preflighted collection and capture its definition independently of its rows.
 * @param plan - Collection input node.
 * @param batch - Its preflighted plan.
 * @returns Samples indexed by canonical key, rejecting duplicates.
 */
export function indexBatch(plan: CompiledWorkflowNode, batch: CompiledWorkflowBatch): IndexedBatch {
  const { params: { batch: _table, ...params }, ...node } = plan.node
  const sourceFingerprint = receiptHash({ node, params, slots: batch.slots })
  const samples = new Map<string, CompiledWorkflowSample>()
  for (const sample of batch.samples) {
    if (samples.has(sample.itemKey)) throw new WorkflowRunError('DUPLICATE_BATCH_KEY')
    samples.set(sample.itemKey, sample)
  }
  return { nodeId: plan.node.nodeId, sourceFingerprint, slots: batch.slots, samples }
}

/** Resolve the same key in every participating input table. A missing key aborts the join.
 * @param batches - Distinct collection inputs of a keyed task group.
 * @param itemKey - Canonical sample key.
 * @returns Sample data with a digest over each participating collection's inputs.
 */
export function batchSample(batches: readonly IndexedBatch[], itemKey: string): BatchSample {
  const inputs = new Map<string, string>()
  const sources = Object.fromEntries(batches.map(({ nodeId, slots, samples }) => {
    const sample = samples.get(itemKey)
    if (!sample) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
    inputs.set(nodeId, sample.inputDigest)
    return [nodeId, { ...sample, slots }]
  }))
  const inputDigest = (inputs.size === 1 && inputs.values().next().value) || receiptHash(Object.fromEntries(inputs))
  return { inputDigest, sources }
}

/** Check whether batch dispatch may bind a rendered path to a tool parameter.
 * @param plan - Tool that may consume a rendered destination.
 * @param parameter - Exact native path parameter.
 * @returns Whether the workflow declares a writable destination for the parameter.
 */
export function acceptsOutputTarget(plan: CompiledWorkflowNode, parameter: string): boolean {
  const contract = plan.workflowContract
  return contract?.sideEffects === 'workspace_write' && !contract.inputs.some(port => port.name === parameter) &&
    (contract.outputs.some(port => port.name === parameter) ||
      (/^output(?:$|[A-Z_])/u.test(parameter) && typeof plan.node.params[parameter] === 'string') ||
      (plan.extensionBinding !== undefined && (parameter === 'output_dir' || parameter === 'output_path')))
}

/** Identify an approved keyed node for reuse across run revisions.
 * @param plan - Approved keyed node.
 * @param assetSnapshotDigest - Approved asset inventory identity.
 * @param fanSource - Collection metadata for a table-driven fan-out.
 * @returns Node identity scoped to one sample. Its input digest and upstream receipts are compared separately.
 */
export function batchNodeFingerprint(plan: CompiledWorkflowNode, assetSnapshotDigest: string, fanSource?: IndexedBatch): string {
  const { node, workflowContract, incoming, outputs } = plan
  return receiptHash({ node, workflowContract, incoming, outputs, assetSnapshotDigest, source: fanSource?.sourceFingerprint })
}

/** Resolve the table scope of each enabled keyed node. Incompatible key sets yield an empty map.
 * @param compiled - Approved plan in dependency order.
 * @returns The compatible input tables of enabled keyed nodes. Invalid joins are refused by the dispatch planner.
 */
export function keyedBatchScopes(compiled: { nodePlans: readonly CompiledWorkflowNode[] }): Map<string, IndexedBatch[]> {
  const sources = new Map(compiled.nodePlans.flatMap(plan => plan.batch ? [[plan.node.nodeId, indexBatch(plan, plan.batch)]] : []))
  const keyed = new Map<string, IndexedBatch[]>()
  for (const { node, incoming, collect } of compiled.nodePlans) {
    if (collect) continue
    const tables = new Set(incoming.flatMap((edge) => {
      const source = node.kind === 'fan_out' && edge.toPort === 'input' && sources.get(edge.fromNodeId)
      return source ? [source] : keyed.get(edge.fromNodeId) ?? []
    }))
    if (tables.size) keyed.set(node.nodeId, [...tables])
  }
  if ([...keyed.values()].some(([first, ...rest]) => first && rest.some(batch => batch.samples.size !== first.samples.size ||
    [...first.samples.keys()].some(key => !batch.samples.has(key))))) return new Map()
  for (const { node } of compiled.nodePlans) {
    if (node.enabled === false) keyed.delete(node.nodeId)
  }
  return keyed
}

/** Identify the workspace paths actually bound by this table, excluding resource IDs and unused columns.
 * @param batch - Validated collection.
 * @returns Distinct paths in stable order.
 */
export function batchPaths(batch: CompiledWorkflowBatch): string[] {
  return [...new Set(batch.samples.flatMap(({ inputs }) => Object.entries(inputs)
    .flatMap(([port, path]) => batch.slots[port]?.type === 'path' ? [path] : [])))].sort()
}

const skippedError = z.object({ code: workflowReduceBusinessCode })

/** Resolve one collection against current sample rows and their sealed receipts.
 * @param db - Connection holding the dispatch or export transaction.
 * @param runId - Run owning the parent checkpoints.
 * @param plan - Compiled collection or reduction.
 * @param batches - Tables defining the expected keys. Positional collections have none.
 * @returns Values and receipts in the same order, with separate classified skips and optional reduction inputs.
 */
export function collectBatch(db: DatabaseSync, runId: WorkflowRunId, plan: CompiledWorkflowNode,
  batches: readonly IndexedBatch[]): Collection {
  const [edge] = plan.incoming
  if (!edge) throw new WorkflowRunError('INVALID_BINDINGS')
  const { fromNodeId: parentNodeId, fromPort } = edge
  const rows = db.prepare(`SELECT s.item_key AS key,s.state AS status,s.outputs_json AS ports,s.verified_facts_json AS facts,
    s.error_json AS failure,s.input_digest AS input,s.receipt_digest AS checkpoint,n.revision AS current_revision,r.*
    FROM workflow_samples s JOIN workflow_nodes n USING(run_id,node_id)
    LEFT JOIN workflow_step_receipts r ON r.receipt_digest=s.receipt_digest
    WHERE s.run_id=? AND s.node_id=? AND n.state='completed' AND n.verified=1 ORDER BY s.sample_index`).all(runId, parentNodeId)
  if (!rows.length) throw new WorkflowRunError('NODE_NOT_READY')
  const byKey = new Map(rows.map(row => [String(row.key), row]))
  const first = batches[0]
  if (first && rows.length !== first.samples.size) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
  const values: WorkflowNodeResult['value'][] = []
  const parents: WorkflowStepReceipt[] = []
  const skippedBatchItems = []
  const measurements: { value: unknown; facts: unknown }[] = []
  for (const itemKey of first?.samples.keys() ?? byKey.keys()) {
    const row = byKey.get(itemKey)
    if (!row) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
    const { key, status, ports, facts, failure, input, checkpoint, current_revision: revision, ...raw } = row
    if (first && input !== batchSample(batches, itemKey).inputDigest) throw new WorkflowReceiptError()
    if (status === 'skipped_business_error' && first && checkpoint === null) {
      const { code } = skippedError.parse(JSON.parse(String(failure)))
      skippedBatchItems.push({ itemKey, code })
      continue
    }
    const parent = readReceipt(raw)
    if (status !== 'completed' || parent.stepStatus !== 'completed' || parent.runId !== runId ||
      parent.stepId !== parentNodeId || parent.itemKey !== key || parent.revision > Number(revision) ||
      (first && parent.metadata.batchInputDigest !== input)) throw new WorkflowReceiptError()
    const value = checkpointPorts(parent, ports, facts)[fromPort]
    if (value == null) throw new WorkflowRunError('INVALID_BINDINGS')
    if (plan.node.kind === 'reduce') {
      const { valueField } = plan.node.params
      const measured = valueField === undefined ? value :
        typeof value === 'object' && !Array.isArray(value) ? value[valueField] : undefined
      measurements.push({ value: measured, facts: JSON.parse(String(facts)) })
    }
    parents.push(parent)
    values.push(value)
  }
  const collection = { values, parents, skippedBatchItems }
  if (plan.node.kind !== 'reduce') return { ...collection, reduction: undefined }
  if (!plan.reduce || first?.nodeId !== plan.reduce.batchNodeId) throw new WorkflowReceiptError()
  const parentMetric = reductionMetric(plan.node.params.valueField ?? fromPort, measurements)
  const source = { ...plan.reduce, parentNodeId, fromPort, params: plan.node.params, ...(parentMetric && { parentMetric }) }
  const completed = parents.map(({ itemKey, metadata }, index) => {
    const value = values[index]
    const fields = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    return {
      itemKey, value, sampled: fields.sampled === true || metadata.coverage?.sampled === true,
      truncated: fields.truncated === true || metadata.coverage?.truncated === true,
    }
  })
  const input = { completed, skipped: skippedBatchItems }
  const inputDigest = reductionDigest(source, completed, skippedBatchItems, parents.map(parent => parent.receiptDigest))
  return { ...collection, reduction: { source, input, inputDigest } }
}

/** Verified parent receipts and resolved values from one collection edge. */
export type Collection = {
  values: WorkflowNodeResult['value'][]
  parents: WorkflowStepReceipt[]
  skippedBatchItems: NonNullable<WorkflowStepReceipt['metadata']['skippedBatchItems']>
  reduction: {
    source: Omit<NonNullable<WorkflowStepReceipt['metadata']['reduce']>, 'outputs'>
    input: WorkflowReduceInput
    inputDigest: string
  } | undefined
}
