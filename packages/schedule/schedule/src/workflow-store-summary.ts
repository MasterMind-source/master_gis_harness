/** Current run state and progress without loading execution payloads into the Host. */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { decodeRow, rows } from './workflow-db.ts'
import type { WorkflowFanOutProgress, WorkflowFence } from './workflow-remote-types.ts'
import { readAuthorizedRun, type WorkflowRunId } from './workflow-store-reads.ts'

const nodeState = rows.node.pick({ nodeId: true, state: true, attempt: true, verified: true })

type NodeProgress = ReturnType<typeof nodeState.parse> & { fanOutProgress?: WorkflowFanOutProgress }

/** Run state, current counters and per-node progress from one SQLite snapshot. */
export interface WorkflowStoreRunSummary extends ReturnType<typeof readAuthorizedRun> {
  runId: WorkflowRunId
  fence: WorkflowFence
  /** Opaque equality token covering run metadata, checkpoint progress and receipt states and digests. */
  version: string
  nodes: NodeProgress[]
}

function emptyProgress(): WorkflowFanOutProgress {
  return { total: 0, completed: 0, succeeded: 0, reused: 0, skipped: 0, failed: 0, aborted: 0, running: 0, pending: 0 }
}

function countSample(counts: WorkflowFanOutProgress, state: unknown, reused: boolean, terminal: boolean) {
  counts.total++
  if (state === 'completed') {
    counts.completed++
    counts[reused ? 'reused' : 'succeeded']++
  } else if (state === 'skipped_business_error') counts.skipped++
  else if (state === 'failed') counts.failed++
  else if (!terminal && state === 'running') counts.running++
  else if (!terminal && (state === 'pending' || state === 'pending_reuse')) counts.pending++
  else counts.aborted++
}

// Positional scopes have no seed rows. Read only array cardinalities and graph links.
function countUnclaimed(db: DatabaseSync, runId: WorkflowRunId, progress: Map<string, WorkflowFanOutProgress>, terminal: boolean) {
  const edges = db.prepare(`WITH authored AS (
      SELECT json_extract(node.value,'$.nodeId') AS id,node.value FROM workflow_runs run,
        json_each(run.workflow_json,'$.nodes') node WHERE run.run_id=?
    ), edges AS (
      SELECT json_extract(edge.value,'$.fromNodeId') AS source,json_extract(edge.value,'$.fromPort') AS port,
        json_extract(edge.value,'$.toNodeId') AS target,json_extract(edge.value,'$.toPort') AS slot
      FROM workflow_runs run,json_each(run.workflow_json,'$.edges') edge WHERE run.run_id=?
    )
    SELECT edge.source,edge.target,json_extract(target.value,'$.kind') AS kind,
      CASE WHEN json_extract(target.value,'$.kind')='fan_out' AND edge.slot='input'
          AND json_extract(target.value,'$.enabled') IS NOT 0 AND
          (json_extract(source.value,'$.kind')<>'input' OR json_type(source.value,'$.params.batch') IS NULL)
        THEN CASE WHEN parent.verified=1 THEN (
          SELECT json_array_length(port.value) FROM json_each(parent.outputs_json) port
          WHERE port.key=edge.port AND port.type='array'
        ) WHEN json_extract(source.value,'$.kind')='input' THEN (
          SELECT json_array_length(items) FROM (
            SELECT coalesce(nullif(source.value -> '$.params.value','null'),source.value -> '$.params.items') AS items
          ) WHERE json_type(items)='array'
        ) END
      END AS item_count
    FROM edges edge JOIN authored source ON source.id=edge.source JOIN authored target ON target.id=edge.target
    LEFT JOIN workflow_nodes parent ON parent.run_id=? AND parent.node_id=edge.source`).all(runId, runId, runId)
  const outgoing = Map.groupBy(edges, edge => edge.source)
  for (const { target, item_count: count } of edges) {
    if (typeof count !== 'number' || typeof target !== 'string') continue
    const scope = new Set([target])
    for (const id of scope) {
      const counts = progress.get(id) ?? emptyProgress()
      const remaining = Math.max(0, count - counts.total)
      counts[terminal ? 'aborted' : 'pending'] += remaining
      counts.total += remaining
      progress.set(id, counts)
      for (const edge of outgoing.get(id) ?? []) {
        if (typeof edge.target === 'string' && progress.has(edge.target) && edge.kind !== 'fan_out') scope.add(edge.target)
      }
    }
  }
}

/** Read a Session's current run without materializing full snapshots or receipt payloads.
 * @param db - Store connection holding the read snapshot.
 * @param sessionId - Required owner.
 * @param runId - Run to inspect.
 * @returns Current run and node progress with an opaque version for equality checks.
 */
export function readRunSummary(db: DatabaseSync, sessionId: SessionId, runId: WorkflowRunId): WorkflowStoreRunSummary {
  const run = readAuthorizedRun(db, sessionId, runId)
  const { revision, leaseGeneration, state } = run
  const terminal = state === 'completed' || state === 'failed' || state === 'cancelled'
  const hash = createHash('sha256').update(JSON.stringify({ runId, run }) + '\n')
  const progress = new Map<string, WorkflowFanOutProgress>()
  for (const row of db.prepare(`SELECT node_id,item_key,state,receipt_digest,
    json_type(params_json,'$.reused')='true' AS reused FROM workflow_samples WHERE run_id=?
    ORDER BY node_id,item_key`).iterate(runId)) {
    const nodeId = String(row.node_id)
    const counts = progress.get(nodeId) ?? emptyProgress()
    progress.set(nodeId, counts)
    countSample(counts, row.state, row.reused === 1, terminal)
    hash.update(JSON.stringify(row) + '\n')
  }
  countUnclaimed(db, runId, progress, terminal)
  const nodes = db.prepare(`SELECT node_id,state,attempt,verified,receipt_digest FROM workflow_nodes
    WHERE run_id=? AND revision=? ORDER BY rowid`).all(runId, revision).map((row) => {
    const node = nodeState.parse(decodeRow(row))
    const fanOutProgress = progress.get(node.nodeId)
    hash.update(JSON.stringify([row, fanOutProgress]) + '\n')
    return { ...node, ...(fanOutProgress && { fanOutProgress }) }
  })
  for (const row of db.prepare(`SELECT execution_seq,step_status,receipt_digest FROM workflow_step_receipts
    WHERE run_id=? ORDER BY execution_seq`).iterate(runId)) {
    hash.update(JSON.stringify(row) + '\n')
  }
  return { ...run, runId, nodes, version: hash.digest('hex'),
    fence: { expectedRevision: revision, expectedLeaseGeneration: leaseGeneration } }
}
