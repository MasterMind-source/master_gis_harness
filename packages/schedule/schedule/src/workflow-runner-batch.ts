/** Sample identity and rendered destinations for a table-driven DAG. */
import type { CompiledWorkflowBatch, CompiledWorkflowNode, CompiledWorkflowSample } from '@deepseek-ai/dsh-gis-agent-planning'
import { receiptHash } from './workflow-receipts.ts'
import { WorkflowRunError } from './workflow-run-error.ts'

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
