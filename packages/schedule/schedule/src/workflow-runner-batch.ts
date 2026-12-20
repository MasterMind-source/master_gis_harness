/** Sample identity and rendered destinations for a table-driven DAG. */
import type { CompiledWorkflowBatch, CompiledWorkflowNode, CompiledWorkflowSample } from '@deepseek-ai/dsh-gis-agent-planning'
import { receiptHash } from './workflow-receipts.ts'
import { WorkflowRunError } from './workflow-store.ts'

/** One collection, indexed by its compiled key. */
export type IndexedBatch = {
  nodeId: string
  slots: CompiledWorkflowBatch['slots']
  samples: ReadonlyMap<string, CompiledWorkflowSample>
}

/** Source data and aggregate compile-time input identity for one keyed task. */
export type BatchSample = {
  inputDigest: string
  sources: Record<string, CompiledWorkflowSample & Pick<CompiledWorkflowBatch, 'slots'>>
}

/** @param nodeId - Collection input node.
 * @param batch - Its preflighted plan.
 * @returns Samples indexed by canonical key, rejecting duplicates.
 */
export function indexBatch(nodeId: string, batch: CompiledWorkflowBatch): IndexedBatch {
  const samples = new Map<string, CompiledWorkflowSample>()
  for (const sample of batch.samples) {
    if (samples.has(sample.itemKey)) throw new WorkflowRunError('DUPLICATE_BATCH_KEY')
    samples.set(sample.itemKey, sample)
  }
  return { nodeId, slots: batch.slots, samples }
}

/** @param batches - Distinct collection inputs of a keyed task group.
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

/** @param plan - Tool that may consume a rendered destination.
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
