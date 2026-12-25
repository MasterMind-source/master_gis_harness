/** Current workflow checkpoint evidence and detached receipt verification. */
import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  compareWorkflowKeys, reduceWorkflowItems, WorkflowReduceError, type CompiledGisWorkflowV2, type CompiledWorkflowNode,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { isWorkflowBusinessError } from './workflow-batch-errors.ts'
import { buildWorkflowComparison, type WorkflowComparison } from './workflow-compare.ts'
import { checkpointPorts, readReceipt, receiptHash, WorkflowReceiptError, type WorkflowStepReceipt } from './workflow-receipts.ts'
import type { WorkflowRemoteFact } from './workflow-remote-types.ts'
import { WorkflowRunError } from './workflow-run-error.ts'
import { batchSample, collectBatch, keyedBatchScopes, type IndexedBatch } from './workflow-runner-batch.ts'
import { readAuthorizedRun, snapshotVerifiedFacts, type WorkflowRunId } from './workflow-store-reads.ts'

function readLinkedCheckpoint(row: Record<string, SQLOutputValue>, runId: WorkflowRunId, nodeId: SQLOutputValue | undefined,
  itemKey: SQLOutputValue | undefined) {
  const { ports, facts, ...receiptRow } = row
  const receipt = readReceipt(receiptRow)
  const outputs = checkpointPorts(receipt, ports, facts)
  if (receipt.runId !== runId || receipt.stepId !== nodeId || receipt.itemKey !== itemKey ||
    receipt.stepStatus !== 'completed') throw new WorkflowReceiptError()
  return { receipt, outputs, facts }
}

/** Read completed executions across revisions.
 * @param db - Store connection.
 * @param runId - Host-authorized run.
 * @param stepId - Optional node filter.
 * @param itemKey - Optional sample key, or the empty string for a scalar step.
 * @returns Checked receipts in ascending execution sequence.
 */
export function listStepReceipts(db: DatabaseSync, runId: WorkflowRunId, stepId?: string, itemKey?: string): WorkflowStepReceipt[] {
  const filters = [stepId === undefined ? '' : ' AND step_id=?', itemKey === undefined ? '' : ' AND item_key=?']
  const args = [runId, stepId, itemKey].filter(value => value !== undefined)
  return db.prepare(`SELECT * FROM workflow_step_receipts WHERE run_id=? AND step_status='completed'
    ${filters.join('')} ORDER BY execution_seq`).all(...args).map(readReceipt)
}

/** Read the receipt attached to a completed checkpoint.
 * @param db - Store connection.
 * @param runId - Host-authorized run.
 * @param stepId - Checkpoint node.
 * @param itemKey - Sample key, or the empty string for a scalar step.
 * @returns Checked receipt, if a completed checkpoint links to one.
 */
export function getStepReceipt(db: DatabaseSync, runId: WorkflowRunId, stepId: string, itemKey = ''): WorkflowStepReceipt | undefined {
  const checkpoint = itemKey === ''
    ? 'workflow_nodes c LEFT JOIN workflow_step_receipts r USING(receipt_digest) WHERE c.verified=1'
    : 'workflow_samples c LEFT JOIN workflow_step_receipts r USING(receipt_digest) WHERE c.item_key=?'
  const raw = db.prepare(`SELECT c.outputs_json AS ports,c.verified_facts_json AS facts,r.* FROM ${checkpoint}
    AND c.run_id=? AND c.node_id=? AND c.state='completed' AND c.receipt_digest IS NOT NULL`)
    .get(...(itemKey ? [itemKey] : []), runId, stepId)
  if (!raw) return
  return readLinkedCheckpoint(raw, runId, stepId, itemKey).receipt
}

/** Page selection in SQLite item-key order. Offset defaults to 0 and limit to 25, with a maximum limit of 100. */
export interface WorkflowNodeEvidencePageRequest {
  offset?: number
  limit?: number
}

/** Receipt-backed metadata for a current completed checkpoint, including reused executions. */
export interface WorkflowNodeEvidence {
  itemKey: string
  executionSeq: number
  revision: number
  receiptDigest: string
  outputPorts: string[]
  outputsDigest: string | null
  verifiedFactsDigest: string | null
  verifiedFacts: WorkflowRemoteFact[]
  outputArtifacts: WorkflowStepReceipt['outputArtifacts']
}

/** One page of current node evidence. Compare versions for the same run and node before combining pages. */
export interface WorkflowNodeEvidencePage {
  runId: WorkflowRunId
  nodeId: string
  version: string
  items: WorkflowNodeEvidence[]
  nextOffset: number | null
}

const pageRequest = z.object({ offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(100).default(25) })

// Exclude unfinished and pre-ledger checkpoints. Samples have no independent revision.
const nodeEvidenceCheckpoints = `WITH current AS (
  SELECT '' AS item_key,NULL AS sample_id,receipt_digest FROM workflow_nodes n
  WHERE run_id=? AND node_id=? AND state='completed' AND verified=1 AND receipt_digest IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM workflow_samples s WHERE s.run_id=n.run_id AND s.node_id=n.node_id)
  UNION ALL
  SELECT item_key,sample_id,receipt_digest FROM workflow_samples
  WHERE run_id=? AND node_id=? AND state='completed' AND receipt_digest IS NOT NULL
)`

/** Read a page of verified checkpoint evidence from the caller's SQLite snapshot.
 * @param db - Store connection holding the read snapshot.
 * @param sessionId - Required run owner.
 * @param runId - Run to inspect.
 * @param nodeId - Node in the current run revision.
 * @param page - Offset and limit for the page.
 * @returns Current checkpoint metadata with an equality token valid across pages from this snapshot.
 * @throws WorkflowReceiptError if any returned checkpoint, receipt or stored output metadata disagrees.
 */
export function readNodeEvidence(db: DatabaseSync, sessionId: SessionId, runId: WorkflowRunId, nodeId: string,
  page: WorkflowNodeEvidencePageRequest): WorkflowNodeEvidencePage {
  const run = readAuthorizedRun(db, sessionId, runId)
  const { offset, limit } = pageRequest.parse(page)
  const node = db.prepare(`SELECT state,verified,receipt_digest FROM workflow_nodes
    WHERE run_id=? AND node_id=? AND revision=?`).get(runId, nodeId, run.revision)
  if (!node) throw new WorkflowRunError('NODE_NOT_READY')
  const hash = createHash('sha256').update(JSON.stringify({ runId, nodeId, run, node }) + '\n')
  let total = 0
  for (const row of db.prepare(`${nodeEvidenceCheckpoints}
    SELECT item_key,receipt_digest FROM current ORDER BY item_key`).iterate(runId, nodeId, runId, nodeId)) {
    hash.update(JSON.stringify(row) + '\n')
    total++
  }
  const items = db.prepare(`${nodeEvidenceCheckpoints}, page AS (
      SELECT * FROM current ORDER BY item_key LIMIT ? OFFSET ?
    )
    SELECT c.item_key AS checkpointItem,coalesce(s.outputs_json,n.outputs_json) AS ports,
      coalesce(s.verified_facts_json,n.verified_facts_json) AS facts,r.*
    FROM page c LEFT JOIN workflow_samples s ON s.sample_id=c.sample_id
    LEFT JOIN workflow_nodes n ON c.sample_id IS NULL AND n.run_id=? AND n.node_id=?
    LEFT JOIN workflow_step_receipts r ON r.receipt_digest=c.receipt_digest
    ORDER BY c.item_key`).all(runId, nodeId, runId, nodeId, limit, offset, runId, nodeId).map(({ checkpointItem, ...row }) => {
    const { receipt, outputs, facts } = readLinkedCheckpoint(row, runId, nodeId, checkpointItem)
    const { itemKey, executionSeq, revision, receiptDigest, outputArtifacts, metadata } = receipt
    if (revision > run.revision) throw new WorkflowReceiptError()
    const verifiedFacts = snapshotVerifiedFacts.safeParse(JSON.parse(String(facts)))
    if (!verifiedFacts.success) throw new WorkflowReceiptError(verifiedFacts.error)
    return {
      itemKey, executionSeq, revision, receiptDigest, outputArtifacts, verifiedFacts: verifiedFacts.data,
      outputPorts: Object.keys(outputs).sort(), outputsDigest: metadata.outputsDigest, verifiedFactsDigest: metadata.verifiedFactsDigest,
    }
  })
  const after = offset + items.length
  return { runId, nodeId, items, nextOffset: after < total ? after : null, version: hash.digest('hex') }
}

/** Compare current checkpoints in a single caller-owned SQLite snapshot.
 * @param db - Store connection holding the read snapshot.
 * @param sessionId - Owner required for each run.
 * @param runIds - Runs in baseline-first order.
 * @returns Redacted comparison of checked checkpoint facts.
 */
export function readRunComparison(db: DatabaseSync, sessionId: SessionId, runIds: readonly WorkflowRunId[]): WorkflowComparison {
  const owner = db.prepare('SELECT session_id FROM workflow_runs WHERE run_id=?')
  for (const runId of runIds) {
    if (owner.get(runId)?.session_id !== sessionId) throw new WorkflowRunError('RUN_NOT_FOUND')
  }
  return buildWorkflowComparison(runIds.map((runId) => {
    const checkpoints = []
    for (const { node, item, ports, facts, checkpointDigest, ...row } of currentCheckpoints(db, runId)) {
      if (checkpointDigest === null) continue
      const step = readReceipt(row)
      if (step.runId !== runId || step.stepId !== node || step.itemKey !== item ||
        step.stepStatus !== 'completed' || typeof facts !== 'string') throw new WorkflowReceiptError()
      checkpointPorts(step, ports, facts)
      checkpoints.push({ step, facts })
    }
    return { runId, checkpoints }
  }))
}

// Sample keys are unique per node. Equal cardinality and plan membership establish exact coverage.
function coveredSamples(db: DatabaseSync, runId: WorkflowRunId, compiled: CompiledGisWorkflowV2) {
  const { workflow: { revision, budget }, nodePlans } = compiled
  const nodes = db.prepare(`SELECT node_id,state,verified,outputs_json,receipt_digest FROM workflow_nodes
    WHERE run_id=? AND revision=?`).all(runId, revision)
  const stored = new Map(nodes.map(row => [String(row.node_id), row]))
  if (stored.size !== nodePlans.length) return
  const scopes = keyedBatchScopes(compiled)
  const positions = new Map<string, number>()
  const samples = db.prepare(`SELECT item_key,state,error_json,receipt_digest,input_digest FROM workflow_samples
    WHERE run_id=? AND node_id=?`)
  const skipped = new Map<string, { itemKey: string; code: string }[]>()
  for (const { node, incoming, collect } of nodePlans) {
    const { nodeId } = node
    const row = stored.get(nodeId)
    if (!row) return
    const rows = samples.all(runId, nodeId)
    if (node.enabled === false) {
      if (row.state !== 'skipped' || rows.length) return
      continue
    }
    if (row.state !== 'completed' || row.verified !== 1) return
    const batches = scopes.get(nodeId)
    const keys = batches?.[0]?.samples
    let count = 0
    if (!keys && !collect) {
      if (node.kind === 'fan_out') {
        const source = incoming.find(edge => edge.toPort === 'input')
        if (!source) return
        const outputs = z.record(z.string(), z.json()).parse(JSON.parse(String(stored.get(source.fromNodeId)?.outputs_json)))
        const items = outputs[source.fromPort]
        if (!Array.isArray(items) || !items.length || items.length > budget.maxFanOutItems) return
        count = items.length
      } else {
        count = Math.max(0, ...incoming.map(edge => positions.get(edge.fromNodeId) ?? 0))
      }
      if (count) positions.set(nodeId, count)
    }
    if (rows.length !== (keys?.size ?? count) || (!rows.length && !row.receipt_digest)) return
    const skips = []
    for (const sample of rows) {
      const itemKey = String(sample.item_key)
      if (keys) {
        if (!keys.has(itemKey) || sample.input_digest !== batchSample(batches, itemKey).inputDigest) return
      } else {
        const index = Number(itemKey)
        if (!Number.isInteger(index) || String(index) !== itemKey || index < 0 || index >= count) return
      }
      if (sample.state === 'skipped_business_error' && keys && sample.receipt_digest === null) {
        const { code } = z.object({ code: z.string().refine(isWorkflowBusinessError) }).parse(JSON.parse(String(sample.error_json)))
        skips.push({ itemKey, code })
      } else if (sample.state !== 'completed' || !sample.receipt_digest) return
    }
    if (skips.length) skipped.set(nodeId, skips.sort((a, b) => compareWorkflowKeys(a.itemKey, b.itemKey)))
  }
  return skipped
}

/** Replay a recorded reduction against frozen parent outputs.
 * @param db - Store connection holding the caller's snapshot.
 * @param runId - Run owning the parent checkpoints.
 * @param plan - Approved reduction step.
 * @param batches - Approved batch inputs.
 * @param step - Completed reduction receipt.
 * @throws WorkflowReceiptError if the inputs or result disagree with the receipt.
 */
export function verifyReduction(db: DatabaseSync, runId: WorkflowRunId, plan: CompiledWorkflowNode, batches: readonly IndexedBatch[],
  step: WorkflowStepReceipt): void {
  const { reduction, parents, skippedBatchItems } = collectBatch(db, runId, plan, batches)
  if (!reduction || !step.metadata.reduce || step.inputDigest !== reduction.inputDigest ||
    step.metadata.nodeFingerprint !== plan.nodeFingerprint ||
    !isDeepStrictEqual(step.upstreamReceiptDigests, parents.map(parent => parent.receiptDigest)) ||
    !isDeepStrictEqual(step.metadata.skippedBatchItems, skippedBatchItems)) throw new WorkflowReceiptError()
  const { source, input } = reduction
  try {
    const outputs = reduceWorkflowItems(source.params, input)
    if (!isDeepStrictEqual(step.metadata.reduce, { ...source, outputs })) throw new WorkflowReceiptError()
  } catch (error) {
    if (error instanceof WorkflowReduceError) throw new WorkflowReceiptError(error)
    throw error
  }
}

function currentCheckpoints(db: DatabaseSync, runId: WorkflowRunId) {
  return db.prepare(`WITH current AS (
    SELECT node_id, '' AS item_key, receipt_digest, outputs_json, verified_facts_json FROM workflow_nodes n
    WHERE run_id=? AND state='completed' AND verified=1 AND NOT EXISTS
      (SELECT 1 FROM workflow_samples s WHERE s.run_id=n.run_id AND s.node_id=n.node_id)
    UNION ALL
    SELECT node_id,item_key,receipt_digest,outputs_json,verified_facts_json FROM workflow_samples
    WHERE run_id=? AND state='completed'
  ) SELECT c.node_id AS node, c.item_key AS item, c.outputs_json AS ports, c.verified_facts_json AS facts,
    c.receipt_digest AS checkpointDigest, r.*
    FROM current c LEFT JOIN workflow_step_receipts r ON r.receipt_digest=c.receipt_digest
    ORDER BY r.execution_seq`).iterate(runId, runId)
}

/** Verify receipt coverage for finalization or export under the caller's transaction.
 * @param db - Store connection holding the caller's snapshot.
 * @param runId - Host-authorized run.
 * @param compiled - Frozen plan for the run's current revision.
 * @param verify - Replay a reduction in the same transaction.
 * @returns Checked current receipts in execution order, if plan coverage is complete.
 */
export function readCompletedReceipts(
  db: DatabaseSync, runId: WorkflowRunId, compiled: CompiledGisWorkflowV2,
  verify: (plan: CompiledWorkflowNode, batches: readonly IndexedBatch[], step: WorkflowStepReceipt) => void,
): WorkflowStepReceipt[] | undefined {
  const skipped = coveredSamples(db, runId, compiled)
  if (!skipped) return
  const { workflow: { revision }, approvalDigests: { graphDigest }, nodePlans } = compiled
  const scopes = keyedBatchScopes(compiled)
  const byStep = new Map(nodePlans.map(plan => [plan.node.nodeId, plan]))
  const seen = new Map<string, Map<string, WorkflowStepReceipt>>()
  const receipts: WorkflowStepReceipt[] = []
  for (const { node, item, ports, facts, checkpointDigest: _checkpointDigest, ...row } of currentCheckpoints(db, runId)) {
    const step = readReceipt(row)
    const plan = byStep.get(step.stepId)
    const authored = plan?.node
    if (!authored || step.runId !== runId || step.stepId !== node || step.itemKey !== item ||
      step.stepStatus !== 'completed' || step.revision > revision || step.paramsDigest !== receiptHash(authored.params) ||
      step.toolName !== (authored.kind === 'tool' ? authored.toolName : null) ||
      (step.revision === revision && step.dagDigest !== graphDigest)) throw new WorkflowReceiptError()
    checkpointPorts(step, ports, facts)
    if (plan.reduce) {
      verify(plan, scopes.get(plan.incoming[0]?.fromNodeId ?? '') ?? [], step)
    } else if (step.metadata.reduce) throw new WorkflowReceiptError()
    const tables = scopes.get(step.stepId)
    if (tables && step.metadata.batchInputDigest !== batchSample(tables, step.itemKey).inputDigest) throw new WorkflowReceiptError()
    const upstreamIds = new Set(plan.incoming.map(edge => edge.fromNodeId))
    const { collectedFrom, batchSource, skippedBatchItems } = step.metadata
    const collection = collectedFrom ?? (skippedBatchItems?.length ? [...upstreamIds][0] : undefined)
    if (Boolean(plan.collect) !== (collection !== undefined)) throw new WorkflowReceiptError()
    if (collection !== undefined && (step.itemKey !== '' ||
      upstreamIds.size !== 1 || !upstreamIds.has(collection) ||
      !isDeepStrictEqual(skippedBatchItems ?? [], skipped.get(collection) ?? []))) throw new WorkflowReceiptError()
    if (batchSource !== undefined && (authored.kind !== 'fan_out' || step.itemKey === '' ||
      !step.metadata.batchInputDigest || !step.metadata.sampleFingerprint || !upstreamIds.has(batchSource) ||
      !Object.hasOwn(byStep.get(batchSource)?.node.params ?? {}, 'batch'))) throw new WorkflowReceiptError()
    const expected = [...upstreamIds].flatMap((id) => {
      if (id === batchSource) return []
      const upstream = seen.get(id)
      if (id !== collection) return [(upstream?.get(step.itemKey) ?? upstream?.get(''))?.receiptDigest]
      if (!upstream?.size && skippedBatchItems?.length && collectedFrom === undefined) return []
      if (!upstream?.size || upstream.has('') || collectedFrom === undefined) throw new WorkflowReceiptError()
      const samples = [...upstream.values()]
      if (samples[0]?.metadata.batchInputDigest !== undefined) {
        samples.sort((a, b) => compareWorkflowKeys(a.itemKey, b.itemKey))
      }
      return samples.map(sample => sample.receiptDigest)
    })
    if (!isDeepStrictEqual(expected, step.upstreamReceiptDigests)) throw new WorkflowReceiptError()
    const items = seen.get(step.stepId) ?? new Map<string, WorkflowStepReceipt>()
    if (items.has(step.itemKey)) throw new WorkflowReceiptError()
    items.set(step.itemKey, step)
    seen.set(step.stepId, items)
    receipts.push(step)
  }
  return receipts
}
