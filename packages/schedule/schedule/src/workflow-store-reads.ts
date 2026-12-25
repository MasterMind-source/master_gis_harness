/** Run inventory, full snapshots and terminal batch summaries on the Store connection. */
import type { DatabaseSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { gisWorkflowV2Schema, type GisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'
import { buildWorkflowBatchSummary, type WorkflowBatchSummary } from './workflow-batch-summary.ts'
import { decodeRow, rows } from './workflow-db.ts'
import type { WorkflowFence } from './workflow-remote-types.ts'
import type { WorkflowStepReceipt } from './workflow-receipts.ts'
import { WorkflowRunError } from './workflow-run-error.ts'

/** Identifier of a single persisted workflow execution. */
export type WorkflowRunId = Branded<'GisWorkflowRunId'>

/** Decoded workflow run row shared by the Store and its read projections. */
export type WorkflowRunRow = z.output<typeof rows.run>

/** Checkpoint facts including optional comparison dimensions. */
export const snapshotVerifiedFacts = rows.node.shape.verifiedFacts.element.extend({
  dataset: z.string().exactOptional(), split: z.string().exactOptional(),
}).array()
const snapshotNode = rows.node.extend({ verifiedFacts: snapshotVerifiedFacts })
const snapshotSample = rows.sample.extend({ verifiedFacts: snapshotVerifiedFacts })

/** A single consistent read of the current revision, including per-sample facts and their metric dimensions. */
export interface WorkflowSnapshot {
  run: Omit<WorkflowRunRow, 'runId' | 'workflow'> & { runId: WorkflowRunId; workflow: GisWorkflowV2 }
  nodes: (z.output<typeof snapshotNode> & { toolName: string | null; dirty: boolean })[]
  samples: z.output<typeof snapshotSample>[]
  artifacts: z.output<typeof rows.artifact>[]
  revisionAudit: z.output<typeof rows.revision>[]
  verifiedFacts: z.output<typeof snapshotNode>['verifiedFacts']
  activeLease: { ownerId: string; revision: number; leaseGeneration: number } | null
  fence: WorkflowFence
}

const runListRow = rows.run.pick({
  runId: true, workflowId: true, revision: true, leaseGeneration: true, state: true,
  graphDigest: true, paramsDigest: true, assetSnapshotDigest: true, budgetDigest: true,
  approvedBy: true, approvedAt: true, error: true,
}).extend({ name: z.string() })

// Batch export recomputes the facts digest over every stored field.
const batchSummarySample = rows.sample.extend({ verifiedFacts: rows.sample.shape.verifiedFacts.element.loose().array() })

/** Read the inventory row projection for one Session.
 * @param db - Store connection.
 * @param sessionId - Owner of the runs.
 * @returns Runs in descending update order.
 */
export function listRuns(db: DatabaseSync, sessionId: SessionId): z.output<typeof runListRow>[] {
  return db.prepare(`SELECT run_id, workflow_id, json_extract(workflow_json, '$.name') AS name,
    revision, lease_generation, state, graph_digest, params_digest, asset_snapshot_digest,
    budget_digest, approved_by, approved_at, error_json
    FROM workflow_runs WHERE session_id=? ORDER BY updated_at DESC, run_id`)
    .all(sessionId).map(row => runListRow.parse(decodeRow(row)))
}

const runHeader = rows.run.pick({
  workflowId: true, state: true, revision: true, leaseGeneration: true,
  graphDigest: true, paramsDigest: true, assetSnapshotDigest: true, budgetDigest: true,
})

/** Read run metadata after matching the owning Session in the caller's snapshot.
 * @param db - Store connection holding the read snapshot.
 * @param sessionId - Required owner.
 * @param runId - Run to inspect.
 * @returns Run state, counters and reviewed digests.
 * @throws WorkflowRunError for missing runs and ownership mismatches.
 */
export function readAuthorizedRun(db: DatabaseSync, sessionId: SessionId, runId: WorkflowRunId): z.output<typeof runHeader> {
  const row = db.prepare(`SELECT workflow_id,state,revision,lease_generation,
    graph_digest,params_digest,asset_snapshot_digest,budget_digest
    FROM workflow_runs WHERE run_id=? AND session_id=?`).get(runId, sessionId)
  if (!row) throw new WorkflowRunError('RUN_NOT_FOUND')
  return runHeader.parse(decodeRow(row))
}

/** Read the full snapshot from the caller's transaction.
 * @param db - Store connection holding the read snapshot.
 * @param runId - Host-authorized run.
 * @param row - Run row read in the same transaction.
 * @returns Workflow and current checkpoints.
 */
export function readRunSnapshot(db: DatabaseSync, runId: WorkflowRunId, row: WorkflowRunRow): WorkflowSnapshot {
  const run = { ...row, runId, workflow: gisWorkflowV2Schema.parse(row.workflow) }
  const byId = new Map(run.workflow.nodes.map(node => [node.nodeId, node]))
  const nodes = db.prepare('SELECT * FROM workflow_nodes WHERE run_id=? ORDER BY rowid')
    .all(runId).map((item) => {
      const node = snapshotNode.parse(decodeRow(item))
      const authored = byId.get(node.nodeId)
      return { ...node, toolName: authored?.kind === 'tool' ? authored.toolName : null,
        dirty: node.state !== 'completed' && node.state !== 'skipped' }
    })
  const samples = db.prepare('SELECT * FROM workflow_samples WHERE run_id=? ORDER BY sample_index,rowid')
    .all(runId).map(item => snapshotSample.parse(decodeRow(item)))
  const artifacts = db.prepare('SELECT * FROM workflow_artifacts WHERE run_id=? ORDER BY rowid')
    .all(runId).map(item => rows.artifact.parse(decodeRow(item)))
  const revisionAudit = db.prepare('SELECT audit_json FROM workflow_revisions WHERE run_id=? ORDER BY revision')
    .all(runId).map(item => rows.revision.parse(decodeRow(item).audit))
  const { revision, leaseGeneration, ownerId } = run
  return {
    run, nodes, samples, artifacts, revisionAudit, verifiedFacts: [...nodes, ...samples].flatMap(item => item.verifiedFacts),
    activeLease: ownerId ? { ownerId, revision, leaseGeneration } : null,
    fence: { expectedRevision: revision, expectedLeaseGeneration: leaseGeneration },
  }
}

/** Build a terminal batch report from the caller's transaction.
 * @param db - Store connection holding the read snapshot.
 * @param runId - Host-authorized run.
 * @param run - Run row read in the same transaction.
 * @param receiptFor - Current checkpoint receipt lookup in that transaction.
 * @returns Checked sample outcomes and receipt-backed output paths.
 */
export function readBatchSummary(db: DatabaseSync, runId: WorkflowRunId, run: WorkflowRunRow,
  receiptFor: (nodeId: string, itemKey: string) => WorkflowStepReceipt | undefined): WorkflowBatchSummary {
  const { state } = run
  if (state !== 'completed' && state !== 'failed' && state !== 'cancelled') throw new WorkflowRunError('INVALID_STATE')
  const samples = db.prepare(`SELECT * FROM workflow_samples WHERE run_id=?
    AND json_type(params_json,'$.batch')='object' ORDER BY node_id,item_key`)
    .all(runId).map(row => batchSummarySample.parse(decodeRow(row)))
  return buildWorkflowBatchSummary({ ...run, runId, state }, samples, receiptFor)
}
