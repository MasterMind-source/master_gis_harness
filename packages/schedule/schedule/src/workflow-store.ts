/** Host-owned SQLite workflow state. Every existing-run write compares both counters under the writer lock. */
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { SandboxPublication } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileGisWorkflowV2, computeDirtyNodes, gisWorkflowV2Schema, WorkflowValidationError,
  type CompiledWorkflowNode,
  type WorkflowHardFault, type CompiledGisWorkflowV2, type WorkflowApprovalDigests,
  resolveWorkflowContent, type WorkflowContentOptions, type WorkflowExtensionConfig,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { decodeRow, openWorkflowDb, rows } from './workflow-db.ts'
import { importFrozenWorkflowV1ToV2, safeRevision, type FrozenImportOptions } from './workflow-plan.ts'
import {
  persistReceipt, receiptDefinition, WorkflowReceiptError,
  type ReceiptClaim, type WorkflowReceiptBundle, type WorkflowStepReceipt,
} from './workflow-receipts.ts'
import { batchPaths, batchSample, keyedBatchScopes, type IndexedBatch } from './workflow-runner-batch.ts'
import { WorkflowRunError } from './workflow-run-error.ts'
import type { WorkflowBatchSummary } from './workflow-batch-summary.ts'
import type { WorkflowComparison } from './workflow-compare.ts'
import { preparePublication, measurePublication, reserveCopy } from './workflow-publication.ts'

import {
  listRuns, readBatchSummary, readRunSnapshot, type WorkflowRunRow as Run, type WorkflowRunId, type WorkflowSnapshot,
} from './workflow-store-reads.ts'
import {
  getStepReceipt, listStepReceipts, readCompletedReceipts, readNodeEvidence, readRunComparison, verifyReduction,
  type WorkflowNodeEvidencePage, type WorkflowNodeEvidencePageRequest,
} from './workflow-store-receipts.ts'
import { readRunSummary, type WorkflowStoreRunSummary } from './workflow-store-summary.ts'

import type { WorkflowFence } from './workflow-remote-types.ts'

export { WorkflowRunError } from './workflow-run-error.ts'
export type { WorkflowFence } from './workflow-remote-types.ts'

export type { WorkflowRunId, WorkflowSnapshot } from './workflow-store-reads.ts'
export type { WorkflowNodeEvidence, WorkflowNodeEvidencePage, WorkflowNodeEvidencePageRequest } from './workflow-store-receipts.ts'
export type { WorkflowStoreRunSummary } from './workflow-store-summary.ts'

/** Lifetime limit for accepted AI revisions across owners and restarts. */
export const MAX_AI_PROPOSALS = 5

/** Digest review submitted by a trusted approval authority. */
export type WorkflowApproval = WorkflowApprovalDigests & {
  expectedRevision: number
  expectedLeaseGeneration?: number
  /** Deployment sampled by the Host before asking for a decision. Omit for a synchronous review. */
  expectedDeploymentDigest?: string
  approvedBy: string
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u)
const deploymentIdentity = z.object({
  packRevision: sha256,
  bundleVersion: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/u),
  releaseDigest: sha256,
})

/** Host-owned identity of the selected packs, profile bundle and release. */
export type WorkflowDeploymentIdentity = Readonly<z.infer<typeof deploymentIdentity>>

/** Read the active deployment. An unavailable identity disallows approval and dispatch. */
export type ReadWorkflowDeployment = () => WorkflowDeploymentIdentity | undefined

const approvalBinding = /^deployment-v1:([0-9a-f]{64}):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const standaloneDigest = createHash('sha256').update('gis-workflow-standalone').digest('hex')

/** Compare all four approval identities before requesting or recording a decision.
 * @param a - Submitted or persisted identities.
 * @param b - Identities of the reviewed plan.
 * @returns Whether every identity matches.
 */
export function matchesWorkflowApproval(a: WorkflowApprovalDigests, b: WorkflowApprovalDigests): boolean {
  return a.graphDigest === b.graphDigest && a.paramsDigest === b.paramsDigest
    && a.assetSnapshotDigest === b.assetSnapshotDigest && a.budgetDigest === b.budgetDigest
}

function digests(d: WorkflowApprovalDigests) {
  return [d.graphDigest, d.paramsDigest, d.assetSnapshotDigest, d.budgetDigest]
}

// File-backed compilation must finish before BEGIN IMMEDIATE. Report refusals only after checking the fence.
function preflight<T>(check: () => T): () => T {
  try {
    const value = check()
    return () => value
  } catch (error) {
    return () => { throw error }
  }
}

/** Private local file shared by cooperating Hosts. Close after all outstanding dispatches settle. */
export class GisWorkflowStore {
  protected readonly db: DatabaseSync
  // Only an immutable, locally measured draft can supply path identities to a new write.
  private readonly prepared = new WeakSet<object>()

  /** @param path - Private database file in an existing Host-owned directory.
   * @param extensions - Trusted store and signing key settings shared with the executor.
   * @param readDeployment - Live identity for a managed deployment. Omission uses the standalone ledger domain.
   */
  constructor(path: string, private readonly extensions?: WorkflowExtensionConfig,
    private readonly readDeployment?: ReadWorkflowDeployment) {
    this.db = openWorkflowDb(path)
  }

  /** Release the connection without relinquishing durable checkpoints. */
  close(): void { this.db.close() }

  private transaction<T>(begin: 'BEGIN' | 'BEGIN IMMEDIATE', operation: () => T): T {
    this.db.exec(begin)
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * @param runId - Durable run ID.
   * @returns The current row from this connection.
   */
  protected readRun(runId: WorkflowRunId) {
    const row = this.db.prepare('SELECT * FROM workflow_runs WHERE run_id=?').get(runId)
    if (!row) throw new WorkflowRunError('RUN_NOT_FOUND')
    return rows.run.parse(decodeRow(row))
  }

  protected write<T>(runId: WorkflowRunId, fence: WorkflowFence, change: (run: Run) => T): T {
    return this.transaction('BEGIN IMMEDIATE', () => {
      const run = this.readRun(runId)
      if (run.revision !== fence.expectedRevision || run.leaseGeneration !== fence.expectedLeaseGeneration) {
        throw new WorkflowRunError('STALE_REVISION_OR_LEASE')
      }
      const value = change(run)
      this.db.prepare('UPDATE workflow_runs SET updated_at=? WHERE run_id=?').run(Date.now(), runId)
      return value
    })
  }

  private planBeforeWrite(runId: WorkflowRunId) {
    const observed = this.readRun(runId)
    const plan = preflight(() => compileGisWorkflowV2(observed.workflow,
      { extensions: this.extensions, requireFrozenExtensions: true }))
    return (current: Run) => {
      if (!isDeepStrictEqual(current.workflow, observed.workflow)) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
      const compiled = plan()
      this.checkDigests(current, compiled)
      return compiled
    }
  }

  private checkDigests(run: Run, compiled: CompiledGisWorkflowV2) {
    if (!matchesWorkflowApproval(run, compiled.approvalDigests) || compiled.workflow.revision !== run.revision ||
      compiled.workflow.workflowId !== run.workflowId) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
  }

  /**
   * Hash the deployment-v1 JSON fields in pack revision, bundle version and release digest order.
   * @returns The deployment-v1 binding digest, or undefined when a managed deployment has no valid identity.
   */
  deploymentApprovalDigest(): string | undefined {
    if (!this.readDeployment) return standaloneDigest
    const identity = deploymentIdentity.safeParse(this.readDeployment())
    if (!identity.success) return undefined
    const { packRevision, bundleVersion, releaseDigest } = identity.data
    return createHash('sha256').update(JSON.stringify({ packRevision, bundleVersion, releaseDigest })).digest('hex')
  }

  /**
   * Check whether an approval can be used by the active deployment.
   * @param id - Persisted approval ID.
   * @returns Whether the versioned binding matches the active deployment.
   */
  hasDeploymentApproval(id: string | null): boolean {
    const binding = id === null ? null : approvalBinding.exec(id)
    return binding !== null && binding[1] === this.deploymentApprovalDigest()
  }

  private requireDeploymentApproval(id: string | null) {
    if (id === null) throw new WorkflowRunError('APPROVAL_REQUIRED')
    if (!this.hasDeploymentApproval(id)) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
    return id
  }

  protected approved<T>(runId: WorkflowRunId, fence: WorkflowFence,
    change: (run: Run & { approvalId: string }, compiled: CompiledGisWorkflowV2) => T): T {
    const plan = this.planBeforeWrite(runId)
    const result = this.write(runId, fence, (run) => {
      if (run.state === 'cancelled') throw new WorkflowRunError('INVALID_STATE')
      if (run.error?.kind === 'hard_fault') throw new WorkflowRunError('INVALID_STATE')
      const approvalId = this.requireDeploymentApproval(run.approvalId)
      let compiled: CompiledGisWorkflowV2
      try {
        compiled = plan(run)
      } catch (error) {
        if (!(error instanceof WorkflowValidationError) && !(error instanceof WorkflowRunError)) throw error
        const refusal = error.code === 'UNDECLARED_WORKFLOW_CONTRACT' ? error.code : 'APPROVAL_DIGEST_MISMATCH'
        // Keep the pending journal recoverable once the reviewed snapshot is restored.
        if (!run.publicationIntent || !(error instanceof WorkflowValidationError) ||
          error.diagnostic.path !== 'extensionBinding') this.recordFailure(runId, refusal, true)
        return { refusal } as const
      }
      if (!run.ownerId) throw new WorkflowRunError('INVALID_STATE')
      return { value: change({ ...run, approvalId }, compiled) }
    })
    if (result.refusal) throw new WorkflowRunError(result.refusal)
    return result.value
  }

  /**
   * Read the run summaries for one Session in descending update order.
   * @param sessionId - Session whose run inventory is requested.
   * @returns Most recently changed runs with their persisted approval counters.
   */
  listRuns(sessionId: SessionId): ReturnType<typeof listRuns> {
    return listRuns(this.db, sessionId)
  }

  /** Read the current state, fence and node progress for a Session-owned run.
   * @param sessionId - Required owner.
   * @param runId - Run to inspect.
   * @returns Lightweight summary and an opaque equality token for detecting changes.
   * @throws WorkflowRunError with RUN_NOT_FOUND when the run is missing or belongs to another Session.
   */
  getRunSummary(sessionId: SessionId, runId: WorkflowRunId): WorkflowStoreRunSummary {
    return this.transaction('BEGIN', () => readRunSummary(this.db, sessionId, runId))
  }

  /** Page current receipt-backed node evidence in a single read transaction.
   * @param sessionId - Required owner.
   * @param runId - Run to inspect.
   * @param nodeId - Node in the current revision.
   * @param page - Offset and limit in SQLite item-key order. Defaults to the first 25 entries, with a maximum limit of 100.
   * @returns Checked evidence, next offset and an opaque version. Restart from offset zero when page versions differ.
   * @throws WorkflowRunError with RUN_NOT_FOUND for missing or unowned runs, or NODE_NOT_READY for a missing node.
   * @throws WorkflowReceiptError for invalid checkpoint evidence, or ZodError for invalid page arguments.
   */
  listNodeEvidence(sessionId: SessionId, runId: WorkflowRunId, nodeId: string,
    page: WorkflowNodeEvidencePageRequest = {}): WorkflowNodeEvidencePage {
    return this.transaction('BEGIN', () => readNodeEvidence(this.db, sessionId, runId, nodeId, page))
  }

  /**
   * Capture a consistent view of a run and its execution history.
   * @param runId - Run to inspect.
   * @returns Current workflow, approval, lease, checkpoints, facts and artifact states.
   */
  getRunSnapshot(runId: WorkflowRunId): WorkflowSnapshot {
    return this.transaction('BEGIN', () => readRunSnapshot(this.db, runId, this.readRun(runId)))
  }

  /** Read the final per-key batch table in a single SQLite snapshot.
   * @param runId - Host-authorized run.
   * @param sessionId - When supplied, require this owner in the same snapshot as the report.
   * @returns Checked sample outcomes and receipt-backed output paths for a terminal run.
   */
  exportBatchSummary(runId: WorkflowRunId, sessionId?: SessionId): WorkflowBatchSummary {
    return this.transaction('BEGIN', () => {
      const run = this.readRun(runId)
      if (sessionId !== undefined && sessionId !== run.sessionId) throw new WorkflowRunError('RUN_NOT_FOUND')
      return readBatchSummary(this.db, runId, run, (nodeId, itemKey) => this.getStepReceipt(runId, nodeId, itemKey))
    })
  }

  /** Read completed executions across revisions. Each payload is checked independently.
   * @param runId - Host-authorized run.
   * @param stepId - Optional node filter.
   * @param itemKey - Optional sample key, or the empty string for a scalar step.
   * @returns Execution history in ascending sequence order.
   */
  listStepReceipts(runId: WorkflowRunId, stepId?: string, itemKey?: string): WorkflowStepReceipt[] {
    return listStepReceipts(this.db, runId, stepId, itemKey)
  }

  /** Read the receipt attached to the current completed checkpoint and verify its identity.
   * @param runId - Host-authorized run.
   * @param stepId - Workflow node.
   * @param itemKey - Stored sample key, defaulting to the scalar step.
   * @returns Current completed receipt, or undefined for unfinished or pre-ledger checkpoints.
   */
  getStepReceipt(runId: WorkflowRunId, stepId: string, itemKey = ''): WorkflowStepReceipt | undefined {
    return getStepReceipt(this.db, runId, stepId, itemKey)
  }

  /** Compare verified scalar and keyed checkpoints in one read snapshot across all selected runs.
   * @param sessionId - Owner required for every run in the snapshot.
   * @param runIds - Distinct run IDs in baseline-first order.
   * @returns Redacted comparison. Unfinished and pre-ledger checkpoints contribute no facts.
   * @throws WorkflowReceiptError if any linked checkpoint has invalid evidence.
   */
  compareRuns(sessionId: SessionId, runIds: readonly WorkflowRunId[]): WorkflowComparison {
    return this.transaction('BEGIN', () => readRunComparison(this.db, sessionId, runIds))
  }

  /** Check the current executed graph in one SQLite read transaction.
   * @param runId - Host-authorized run.
   * @returns False unless the completed run covers every planned checkpoint and all receipt links verify.
   */
  verifyRunReceiptChain(runId: WorkflowRunId): boolean {
    try {
      this.exportRunReceipts(runId)
      return true
    } catch (error) {
      if (error instanceof WorkflowReceiptError) return false
      throw error
    }
  }

  /** Export a completed run. Use listStepReceipts or getStepReceipt for in-progress checkpoints.
   * @param runId - Host-authorized run.
   * @param sessionId - When supplied, require this owner in the same snapshot as the receipts.
   * @returns Current run state and linked receipts. WorkflowReceiptError rejects incomplete or altered evidence.
   */
  exportRunReceipts(runId: WorkflowRunId, sessionId?: SessionId): WorkflowReceiptBundle {
    return this.transaction('BEGIN', () => {
      const run = this.readRun(runId)
      if (sessionId !== undefined && run.sessionId !== sessionId) throw new WorkflowRunError('RUN_NOT_FOUND')
      if (run.state !== 'completed') throw new WorkflowReceiptError()
      try {
        const compiled = compileGisWorkflowV2(run.workflow, { historicalEvidence: true })
        this.checkDigests(run, compiled)
        const receipts = this.completedReceipts(runId, compiled)
        if (!receipts?.length) throw new WorkflowReceiptError()
        const { workflowId, revision, graphDigest, state } = run
        return { runId, workflowId, revision, state, dagDigest: graphDigest, dagDefinition: receiptDefinition(compiled), receipts }
      } catch (error) {
        if (error instanceof WorkflowValidationError || error instanceof WorkflowRunError ||
          error instanceof z.ZodError || error instanceof SyntaxError) throw new WorkflowReceiptError(error)
        throw error
      }
    })
  }

  // Historical replay uses only the frozen parent ports in the caller's snapshot.
  protected verifyReduction(runId: WorkflowRunId, plan: CompiledWorkflowNode, batches: readonly IndexedBatch[],
    step: WorkflowStepReceipt) {
    verifyReduction(this.db, runId, plan, batches, step)
  }

  // Both finalization and export check the plan under the caller's transaction.
  protected completedReceipts(runId: WorkflowRunId, compiled: CompiledGisWorkflowV2): WorkflowStepReceipt[] | undefined {
    return readCompletedReceipts(this.db, runId, compiled,
      (plan, batches, step) => { this.verifyReduction(runId, plan, batches, step) })
  }

  private insertNode(runId: WorkflowRunId, revision: number, nodeId: string, fingerprint: string, state: string) {
    this.db.prepare(`INSERT INTO workflow_nodes(run_id,node_id,revision,node_fingerprint,state)
      VALUES(?,?,?,?,?)`).run(runId, nodeId, revision, fingerprint, state)
  }

  protected prepareBatchSamples(runId: WorkflowRunId, scopes: ReturnType<typeof keyedBatchScopes>) {
    const list = this.db.prepare('SELECT item_key,state FROM workflow_samples WHERE run_id=? AND node_id=?')
    const remove = this.db.prepare('DELETE FROM workflow_samples WHERE run_id=? AND node_id=? AND item_key=?')
    const seed = this.db.prepare(`INSERT INTO workflow_samples
      (sample_id,run_id,node_id,sample_index,item_key,input_digest,state,params_json)
      VALUES(?,?,?,?,?,?,'pending',?) ON CONFLICT(run_id,node_id,item_key) DO UPDATE SET sample_index=excluded.sample_index,
      params_json=CASE WHEN workflow_samples.state IN ('pending','pending_reuse') THEN excluded.params_json
        ELSE workflow_samples.params_json END`)
    for (const [nodeId, batches] of scopes) {
      const first = batches[0]
      if (!first) continue
      const existing = list.all(runId, nodeId)
      let changed = existing.length !== first.samples.size ||
        existing.some(row => row.state !== 'completed' && row.state !== 'skipped_business_error')
      for (const row of existing) {
        if (typeof row.item_key === 'string' && !first.samples.has(row.item_key)) {
          remove.run(runId, nodeId, row.item_key)
          changed = true
        }
      }
      if (changed) {
        this.db.prepare(`UPDATE workflow_nodes SET state='pending',verified=0,finished_at=NULL
          WHERE run_id=? AND node_id=? AND state='completed'`).run(runId, nodeId)
      }
      let index = 0
      for (const itemKey of first.samples.keys()) {
        const batch = batchSample(batches, itemKey)
        seed.run(randomUUID(), runId, nodeId, index++, itemKey, batch.inputDigest, JSON.stringify({ batch }))
      }
    }
  }

  /** Compile untrusted edits without treating previously saved content as current discovery.
   * @param input - Authored or edited workflow.
   * @returns Metadata-only preview without approval evidence for workspace paths.
   */
  compileDraft(input: unknown): CompiledGisWorkflowV2 {
    const parsed = gisWorkflowV2Schema.safeParse(input)
    if (!parsed.success) {
      throw new WorkflowValidationError({ code: 'INVALID_WORKFLOW', path: parsed.error.issues[0]?.path.join('.') ?? '' })
    }
    for (const node of parsed.data.nodes) {
      const batch = node.params.batch
      if (node.kind === 'input' && batch && typeof batch === 'object' && !Array.isArray(batch)) delete batch.content
    }
    return compileGisWorkflowV2(parsed.data, { extensions: this.extensions })
  }

  /** Measure path slots before review. Caller-supplied content is discarded, including on revision.
   * @param input - Draft workflow or an edited copy of a stored workflow.
   * @param options - Authorized Session root and Host limits.
   * @returns Frozen plan. Pass its workflow once to createRun or updateWorkflowRevision on this store.
   */
  async prepareWorkflow(input: unknown, options: WorkflowContentOptions): Promise<CompiledGisWorkflowV2> {
    const draft = this.compileDraft(input)
    const paths = new Map(draft.nodePlans.flatMap(({ node, batch }) => batch ? [[node.nodeId, batchPaths(batch)]] : []))
    const timeoutMs = Math.min(options.timeoutMs ?? 60_000, Math.ceil(draft.workflow.budget.maxWallClockSec * 1000))
    const measured = await resolveWorkflowContent([...paths.values()].flat(), { ...options, timeoutMs })
    options.signal?.throwIfAborted()
    const workflow = structuredClone(draft.workflow)
    for (const node of workflow.nodes) {
      const names = paths.get(node.nodeId)
      const batch = node.params.batch
      if (!names?.length || !batch || typeof batch !== 'object' || Array.isArray(batch)) continue
      batch.content = names.map((path) => {
        const file = measured.get(path)
        if (!file) throw new WorkflowRunError('INVALID_BINDINGS')
        return { path, kind: file.kind, sizeBytes: file.sizeBytes, sha256: file.sha256 }
      })
    }
    const plan = compileGisWorkflowV2(workflow, { extensions: this.extensions, requireFrozenExtensions: true })
    this.prepared.add(plan.workflow)
    return plan
  }

  private requirePrepared(input: unknown, compiled: CompiledGisWorkflowV2) {
    if (compiled.nodePlans.some(({ batch }) => batch && batchPaths(batch).length) &&
      (!input || typeof input !== 'object' || !this.prepared.delete(input))) {
      throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
    }
  }

  /**
   * Persist a compiled workflow and its pending nodes in one transaction.
   * @param input - Decoded gis-workflow.v2.json. Path tables require the workflow returned by prepareWorkflow.
   * @param sessionId - Owning Session when created for a tool or Remote caller.
   * @returns Fresh run ID at the approval gate, with generation zero.
   */
  createRun(input: unknown, sessionId?: SessionId): WorkflowRunId {
    const compiled = compileGisWorkflowV2(input, { extensions: this.extensions })
    this.requirePrepared(input, compiled)
    const { workflow, approvalDigests, nodePlans } = compiled
    const runId = brandString<WorkflowRunId>(randomUUID())
    const now = Date.now()
    this.transaction('BEGIN IMMEDIATE', () => {
      this.db.prepare(`INSERT INTO workflow_runs(run_id,workflow_id,revision,state,graph_digest,params_digest,
        asset_snapshot_digest,budget_digest,workflow_json,created_at,updated_at,session_id)
        VALUES(?,?,?,'awaiting_approval',?,?,?,?,?,?,?,?)`)
        .run(runId, workflow.workflowId, workflow.revision, ...digests(approvalDigests),
          JSON.stringify(workflow), now, now, sessionId ?? null)
      for (const plan of nodePlans) this.insertNode(runId, workflow.revision, plan.node.nodeId, plan.nodeFingerprint, 'pending')
      this.prepareBatchSamples(runId, keyedBatchScopes(compiled))
    })
    return runId
  }

  /**
   * Create an unapproved run from a reviewed frozen workflow.
   * @param input - Reviewed frozen workflow.
   * @param options - Missing v2 declarations.
   * @param sessionId - Owning Session for remote or tool access.
   * @returns New unapproved run ID.
   */
  importV1Run(input: unknown, options: FrozenImportOptions, sessionId?: SessionId): WorkflowRunId {
    return this.createRun(importFrozenWorkflowV1ToV2(input, options, this.extensions).workflow, sessionId)
  }

  /**
   * Bind approval to the active deployment in the same transaction as the revision and digest checks.
   * @param runId - Run awaiting review.
   * @param approval - Four reviewed digests, actor and optional deployment reviewed by the operator.
   * Omitted generation is sampled before locking.
   * @returns Durable approval ID with a deployment-v1 digest and a unique approval nonce.
   */
  approveRun(runId: WorkflowRunId, approval: WorkflowApproval): string {
    const expectedLeaseGeneration = approval.expectedLeaseGeneration ?? this.readRun(runId).leaseGeneration
    const plan = this.planBeforeWrite(runId)
    return this.write(runId, { ...approval, expectedLeaseGeneration }, (run) => {
      if (run.approvalId !== null) this.requireDeploymentApproval(run.approvalId)
      const deploymentDigest = this.deploymentApprovalDigest()
      if (deploymentDigest === undefined ||
        (approval.expectedDeploymentDigest !== undefined && approval.expectedDeploymentDigest !== deploymentDigest)) {
        throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
      }
      const { approvalDigests, nodePlans } = plan(run)
      if (nodePlans.some(({ batch }) => batch && !batch.content && batchPaths(batch).length)) {
        throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
      }
      if (!matchesWorkflowApproval(approval, approvalDigests)) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
      if (run.state !== 'awaiting_approval' || !approval.approvedBy.trim()) throw new WorkflowRunError('INVALID_STATE')
      const id = `deployment-v1:${deploymentDigest}:${randomUUID()}`
      this.db.prepare("UPDATE workflow_runs SET approval_id=?,approved_by=?,approved_at=?,state='ready',error_json=NULL WHERE run_id=?")
        .run(id, approval.approvedBy, Date.now(), runId)
      return id
    })
  }

  private settleInterrupted(runId: WorkflowRunId, compiled: CompiledGisWorkflowV2) {
    const interrupted = this.db.prepare("SELECT node_id FROM workflow_nodes WHERE run_id=? AND state='running'").all(runId)
    if (!interrupted.length) return
    for (const row of interrupted) {
      const plan = compiled.nodePlans.find(p => p.node.nodeId === row.node_id)
      if (!plan || (plan.node.kind === 'tool' && !plan.workflowContract?.idempotent)) {
        // Published bytes cannot replace the missing tool receipt.
        this.recordFailure(runId, 'UNVERIFIED_RESULT', false)
        return
      }
    }
    this.db.prepare("UPDATE workflow_nodes SET state='pending' WHERE run_id=? AND state='running'").run(runId)
    this.db.prepare("UPDATE workflow_samples SET state='pending' WHERE run_id=? AND state='running'").run(runId)
  }

  /** Explicit takeover fences late commits. Approval refusal leaves the lease and pending publication intact.
   * Interrupted non-idempotent work stops with UNVERIFIED_RESULT.
   * @param runId - Durable run.
   * @param ownerId - New Host identity.
   * @param fence - Last observed counters.
   * @param options - Require idle state for ordinary Host dispatch. Takeover also checks the current deployment.
   * @returns Updated counters for subsequent writes.
   */
  acquireLease(runId: WorkflowRunId, ownerId: string, fence: WorkflowFence, options?: { requireIdle: boolean }): WorkflowFence {
    const plan = this.planBeforeWrite(runId)
    const next = this.write(runId, fence, (run) => {
      if (!ownerId.trim() || run.state === 'cancelled' || run.error?.kind === 'hard_fault') throw new WorkflowRunError('INVALID_STATE')
      const active = this.db.prepare("SELECT node_id FROM workflow_nodes WHERE run_id=? AND state='running'").get(runId)
      if (options?.requireIdle && (active || (run.state !== 'ready' && run.state !== 'paused'))) {
        throw new WorkflowRunError('INVALID_STATE')
      }
      this.requireDeploymentApproval(run.approvalId)
      if (active && !run.publicationIntent) {
        this.settleInterrupted(runId, plan(run))
      }
      this.db.prepare(`UPDATE workflow_runs SET owner_id=?,lease_generation=lease_generation+1,
        state=CASE WHEN state='running' THEN 'paused' ELSE state END WHERE run_id=?`).run(ownerId, runId)
      return { expectedRevision: run.revision, expectedLeaseGeneration: run.leaseGeneration + 1 }
    })
    if (this.readRun(runId).publicationIntent) this.reconcilePublicationIntents(runId, next)
    return next
  }

  /**
   * Suspend further dispatch while allowing the current node to finish.
   * @param runId - Running workflow. The current dispatch may still commit.
   * @param fence - Current counters.
   */
  pauseRun(runId: WorkflowRunId, fence: WorkflowFence): void {
    this.write(runId, fence, (run) => {
      if (run.state !== 'running') throw new WorkflowRunError('INVALID_STATE')
      this.db.prepare("UPDATE workflow_runs SET state='paused' WHERE run_id=?").run(runId)
    })
  }

  /**
   * Cancel unfinished work unless publication is pending.
   * @param runId - Workflow to stop. Already dispatched tools may have side effects.
   * @param fence - Current counters.
   */
  cancelRun(runId: WorkflowRunId, fence: WorkflowFence): void {
    this.write(runId, fence, (run) => {
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      if (run.state === 'completed' || run.state === 'cancelled') throw new WorkflowRunError('INVALID_STATE')
      this.db.prepare("UPDATE workflow_runs SET state='cancelled',owner_id=NULL WHERE run_id=?").run(runId)
      this.db.prepare(`UPDATE workflow_nodes SET state='cancelled',finished_at=? WHERE run_id=?
        AND state IN ('running','pending','dirty')`).run(Date.now(), runId)
      this.db.prepare(`UPDATE workflow_samples SET state='cancelled',finished_at=? WHERE run_id=?
        AND state IN ('running','pending')`).run(Date.now(), runId)
    })
  }

  /**
   * Recompute affected nodes and retain approval only for authorized changes.
   * Monitor revisions check stored approval before validating the proposal. A mismatch commits a hard fault.
   * A manual revision can replace a legacy plan that no longer compiles but must obtain fresh approval.
   * @param runId - Workflow to revise.
   * @param nextWorkflowV2 - Replacement intent. Use prepareWorkflow for path tables. The store assigns the next revision.
   * @param options - Both counters and explicit opt-in to bounded approval reuse.
   * @returns Counters for the new revision.
   */
  updateWorkflowRevision(runId: WorkflowRunId, nextWorkflowV2: unknown,
    options: WorkflowFence & {
      preserveApprovalIfSafe?: boolean
      requireInactive?: boolean
      monitor?: { rationale: string; maxProposals: number }
    }): WorkflowFence {
    const observed = this.readRun(runId)
    const previous = gisWorkflowV2Schema.parse(observed.workflow)
    const priorPlan = options.monitor || options.preserveApprovalIfSafe
      ? preflight(() => compileGisWorkflowV2(previous, { extensions: this.extensions, requireFrozenExtensions: true })) : undefined
    const successor = preflight(() => {
      const draft = gisWorkflowV2Schema.safeParse(nextWorkflowV2)
      if (!draft.success) {
        const path = ['workflow', ...(draft.error.issues[0]?.path ?? [])].join('.')
        throw new WorkflowValidationError({ code: 'INVALID_WORKFLOW', path })
      }
      return compileGisWorkflowV2({ ...draft.data, revision: observed.revision + 1 }, { extensions: this.extensions })
    })
    const result = this.write(runId, options, (run) => {
      if (observed.revision !== run.revision || !isDeepStrictEqual(observed.workflow, run.workflow)) {
        throw new WorkflowRunError('STALE_REVISION_OR_LEASE')
      }
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      if (run.state === 'cancelled' || (options.monitor && run.error?.kind === 'hard_fault')) {
        throw new WorkflowRunError('INVALID_STATE')
      }
      if (options.requireInactive && (run.state === 'running' || run.error?.kind === 'hard_fault' ||
        this.db.prepare("SELECT 1 FROM workflow_nodes WHERE run_id=? AND state='running'").get(runId))) {
        throw new WorkflowRunError('INVALID_STATE')
      }
      if (options.monitor && this.db.prepare("SELECT 1 FROM workflow_nodes WHERE run_id=? AND state='running'").get(runId)) {
        throw new WorkflowRunError('INVALID_STATE')
      }
      const reusableDeployment = (options.monitor || options.preserveApprovalIfSafe) && this.hasDeploymentApproval(run.approvalId)
      if (options.monitor && run.approvalId !== null && !reusableDeployment) {
        this.recordFailure(runId, 'APPROVAL_DIGEST_MISMATCH', true)
        return { fault: 'APPROVAL_DIGEST_MISMATCH' as const }
      }
      let prior: CompiledGisWorkflowV2 | undefined
      if (priorPlan) {
        try {
          prior = priorPlan()
        } catch (error) {
          if (!(error instanceof WorkflowValidationError)) throw error
          if (options.monitor) {
            if (error.code !== 'UNDECLARED_WORKFLOW_CONTRACT' && !run.approvalId) throw error
            const fault = error.code === 'UNDECLARED_WORKFLOW_CONTRACT' ? error.code : 'APPROVAL_DIGEST_MISMATCH'
            this.recordFailure(runId, fault, true)
            return { fault } as const
          }
        }
      }
      if (options.monitor && prior && run.approvalId && (!matchesWorkflowApproval(run, prior.approvalDigests) ||
        previous.revision !== run.revision || previous.workflowId !== run.workflowId)) {
        this.recordFailure(runId, 'APPROVAL_DIGEST_MISMATCH', true)
        return { fault: 'APPROVAL_DIGEST_MISMATCH' as const }
      }
      if (options.monitor) {
        const count = this.db.prepare('SELECT COUNT(*) AS used FROM workflow_revisions WHERE run_id=?').get(runId)
        const cap = Math.min(MAX_AI_PROPOSALS, options.monitor.maxProposals)
        if (!Number.isInteger(cap) || Number(count?.used) >= cap) {
          throw new WorkflowRunError('MONITOR_BUDGET_EXHAUSTED')
        }
      }
      const next = successor()
      const revision = next.workflow.revision
      this.requirePrepared(nextWorkflowV2, next)
      const hasBudget = run.executionMs < previous.budget.maxWallClockSec * 1_000
      const keep = Boolean(prior && options.preserveApprovalIfSafe && run.error?.kind !== 'hard_fault' &&
        reusableDeployment && matchesWorkflowApproval(run, prior.approvalDigests)
        && (!options.monitor || hasBudget) && safeRevision(prior, next))
      const gateReason = keep ? null : hasBudget ? 'REVIEW_REQUIRED' : 'BUDGET_EXCEEDED'
      if (options.monitor && prior) {
        if (matchesWorkflowApproval(prior.approvalDigests, next.approvalDigests)) throw new WorkflowRunError('MONITOR_NO_CHANGES')
        const priorParams = new Map(prior.workflow.nodes.map(node => [node.nodeId, node.params]))
        const nextParams = new Map(next.workflow.nodes.map(node => [node.nodeId, node.params]))
        const changedParams = [...new Set([...priorParams.keys(), ...nextParams.keys()])].flatMap((nodeId) => {
          const before = priorParams.get(nodeId) ?? {}
          const after = nextParams.get(nodeId) ?? {}
          const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
            .filter(key => !isDeepStrictEqual(before[key], after[key]))
          const project = (params: typeof before) => Object.fromEntries(keys.filter(key => Object.hasOwn(params, key))
            .map(key => [key, params[key]]))
          return keys.length ? [{ nodeId, before: project(before), after: project(after) }] : []
        })
        const audit = { proposedBy: 'monitor', revision, leaseGeneration: run.leaseGeneration, changedAt: Date.now(),
          rationale: options.monitor.rationale, changedParams, before: prior.approvalDigests, after: next.approvalDigests,
          approvalPreserved: keep, gateReason }
        this.db.prepare('INSERT INTO workflow_revisions(run_id,revision,audit_json) VALUES(?,?,?)')
          .run(runId, revision, JSON.stringify(audit))
      }
      // Business skips expire with the revision. Their collectors must also resolve the new set of receipts.
      const completed = this.db.prepare(`SELECT node_id,node_fingerprint FROM workflow_nodes n
        WHERE run_id=? AND state='completed' AND verified=1 AND NOT EXISTS (
          SELECT 1 FROM workflow_samples s WHERE s.run_id=n.run_id AND s.node_id=n.node_id AND s.state<>'completed'
        )`).all(runId)
      const fingerprints = Object.fromEntries(completed.map(row => [String(row.node_id), String(row.node_fingerprint)]))
      const changes = computeDirtyNodes(prior ?? previous, next, fingerprints, { historicalEvidence: true })
      this.db.prepare(`UPDATE workflow_runs SET revision=?,workflow_json=?,graph_digest=?,params_digest=?,asset_snapshot_digest=?,
        budget_digest=?,approval_id=?,approved_by=?,approved_at=?,state=?,error_json=? WHERE run_id=?`)
        .run(revision, JSON.stringify(next.workflow), ...digests(next.approvalDigests), keep ? run.approvalId : null,
          keep ? run.approvedBy : null, keep ? run.approvedAt : null, keep ? 'ready' : 'awaiting_approval',
          options.monitor && !keep ? JSON.stringify({ code: gateReason, kind: 'approval_gate' }) : null, runId)
      const keyed = keyedBatchScopes(next)
      const retain = this.db.prepare(`UPDATE workflow_nodes SET revision=?,node_fingerprint=?,state='dirty',
        started_at=NULL,finished_at=NULL,verified=0,outputs_json='{}',verified_facts_json='[]',
        receipt_digest=NULL,error_json=NULL,diagnostic=NULL WHERE run_id=? AND node_id=?
        AND EXISTS (SELECT 1 FROM workflow_samples s WHERE s.run_id=workflow_nodes.run_id
          AND s.node_id=workflow_nodes.node_id AND json_type(s.params_json,'$.batch')='object')`)
      const retained = new Set<string>()
      for (const change of changes) {
        const { nodeId, nodeFingerprint, status } = change
        if (status === 'clean') {
          this.db.prepare('UPDATE workflow_nodes SET revision=? WHERE run_id=? AND node_id=?').run(revision, runId, nodeId)
        } else if (keyed.has(nodeId) && retain.run(revision, nodeFingerprint, runId, nodeId).changes) {
          retained.add(nodeId)
          this.db.prepare(`UPDATE workflow_samples SET state='pending_reuse'
            WHERE run_id=? AND node_id=? AND state='completed'`).run(runId, nodeId)
          this.db.prepare('DELETE FROM workflow_samples WHERE run_id=? AND node_id=? AND state<>\'pending_reuse\'').run(runId, nodeId)
        }
      }
      this.db.prepare('DELETE FROM workflow_nodes WHERE run_id=? AND revision<>?').run(runId, revision)
      for (const change of changes) {
        if (change.status === 'dirty' && !retained.has(change.nodeId)) {
          this.insertNode(runId, revision, change.nodeId, change.nodeFingerprint, 'dirty')
        }
      }
      this.prepareBatchSamples(runId, keyed)
      return { fence: { expectedRevision: revision, expectedLeaseGeneration: run.leaseGeneration } }
    })
    if (result.fault) throw new WorkflowRunError(result.fault)
    return result.fence
  }

  /**
   * Stop the observed revision and require operator review.
   * @param runId - Fenced run to stop.
   * @param fence - Counters attached to the trusted fault.
   * @param code - Non-retryable fault reported by the execution owner.
   * @returns Whether this fault is recorded for the observed run.
   */
  haltForHardFault(runId: WorkflowRunId, fence: WorkflowFence, code: WorkflowHardFault): boolean {
    return this.write(runId, fence, (run) => {
      if (run.state === 'cancelled') return false
      if (run.error?.kind === 'hard_fault') return run.error.code === code
      this.recordFailure(runId, code, true)
      return true
    })
  }

  protected recordFailure(runId: WorkflowRunId, code: string, hard: boolean, diagnostic = code): void {
    const active = this.db.prepare("SELECT node_id FROM workflow_nodes WHERE run_id=? AND state='running'").get(runId)
    const error = JSON.stringify({ code, ...(hard ? { kind: 'hard_fault' } : {}),
      ...(typeof active?.node_id === 'string' ? { nodeId: active.node_id } : {}) })
    const now = Date.now()
    const clearApproval = hard ? ',approval_id=NULL,approved_by=NULL,approved_at=NULL' : ''
    this.db.prepare(`UPDATE workflow_runs SET state='failed',error_json=?${clearApproval} WHERE run_id=?`).run(error, runId)
    this.db.prepare(`UPDATE workflow_nodes SET state='failed',error_json=?,diagnostic=?,finished_at=?
        WHERE run_id=? AND state='running'`).run(error, diagnostic, now, runId)
    this.db.prepare(`UPDATE workflow_samples SET state='failed',error_json=?,finished_at=?
        WHERE run_id=? AND state='running'`).run(error, now, runId)
  }

  /** Commit intent before any target write. Only the trusted Host may supply these paths.
   * @param runId - Approved workflow.
   * @param request - Authorized paths, producing node and current counters.
   * @returns Durable artifact identity.
   */
  recordPublicationIntent(runId: WorkflowRunId, request: WorkflowFence & {
    nodeId: string
    stagedPath: string
    targetPath: string
    sampleId?: string
    mimeType?: string
    sha256?: string
    artifactPath?: string
    sandboxSiblings?: readonly SandboxPublication[]
  }): string {
    const { nodeId, stagedPath, targetPath, sampleId } = request
    const staged = [request, ...(request.sandboxSiblings ?? [])].map(file => measurePublication(file.stagedPath))
    return this.approved(runId, request, (run) => {
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      const sha256 = staged[0]?.()?.sha256
      if (!sha256 || (request.sha256 !== undefined && request.sha256 !== sha256) || !isAbsolute(targetPath) || stagedPath === targetPath) {
        throw new WorkflowRunError('PUBLICATION_CONFLICT')
      }
      const node = this.db.prepare('SELECT state FROM workflow_nodes WHERE run_id=? AND node_id=?').get(runId, nodeId)
      if (!node || (request.sandboxSiblings && (node.state !== 'running' || !['running', 'paused'].includes(run.state)))) {
        throw new WorkflowRunError('NODE_NOT_READY')
      }
      if (sampleId !== undefined && !this.db.prepare(`SELECT 1 FROM workflow_samples
        WHERE run_id=? AND node_id=? AND sample_id=?`).get(runId, nodeId, sampleId)) throw new WorkflowRunError('INVALID_STATE')
      const artifactId = randomUUID()
      const { revision, leaseGeneration } = run
      const sandboxSiblings = request.sandboxSiblings?.map((file, index) => {
        if (!isAbsolute(file.targetPath) || file.stagedPath === file.targetPath || staged[index + 1]?.()?.sha256 !== file.sha256) {
          throw new WorkflowRunError('PUBLICATION_CONFLICT')
        }
        return { ...file, artifactId: randomUUID() }
      })
      const first = { artifactId, artifactPath: request.artifactPath ?? targetPath, stagedPath, targetPath, sha256 }
      const intent = JSON.stringify({ ...first, nodeId, revision, leaseGeneration, sandboxSiblings })
      const now = Date.now()
      const insert = this.db.prepare(`INSERT INTO workflow_artifacts(artifact_id,run_id,node_id,sample_id,artifact_path,sha256,mime_type,
        metadata_json,publication_state,staged_path,target_path,revision,lease_generation,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'{}','intent_recorded',?,?,?,?,?,?)`)
      for (const file of [first, ...(sandboxSiblings ?? [])]) {
        insert.run(file.artifactId, runId, nodeId, sampleId ?? null, file.artifactPath, file.sha256, request.mimeType ?? null,
          file.stagedPath, file.targetPath, revision, leaseGeneration, now, now)
      }
      this.db.prepare('UPDATE workflow_runs SET publication_intent_json=? WHERE run_id=?').run(intent, runId)
      this.db.prepare('UPDATE workflow_nodes SET publication_intent_json=? WHERE run_id=? AND node_id=?').run(intent, runId, nodeId)
      return artifactId
    })
  }

  /**
   * Resolve a pending publication against its recorded paths and digest.
   * @param runId - Approved workflow with at most one outstanding publication.
   * @param fence - Recovery owner's counters. Omission captures the current counters before locking.
   * @returns Durable outcome or null if already settled. I/O errors leave the intent for reconciliation.
   */
  reconcilePublicationIntents(runId: WorkflowRunId, fence?: WorkflowFence): 'published' | 'rolled_back' | null {
    if (!fence) {
      const observed = this.readRun(runId)
      fence = { expectedRevision: observed.revision, expectedLeaseGeneration: observed.leaseGeneration }
    }
    return this.settlePublication(runId, fence)
  }

  /** Confirm a sandbox rename while the producing dispatch still owns the run.
   * @param runId - Leased run.
   * @param fence - Counters captured before tool execution.
   * @param artifactId - First file in the durable intent.
   * @param claim - Producing step's resolved input identity.
   */
  protected confirmPublication(runId: WorkflowRunId, fence: WorkflowFence, artifactId: string, claim: ReceiptClaim): void {
    if (this.settlePublication(runId, fence, artifactId, claim) !== 'published') throw new WorkflowRunError('PUBLICATION_CONFLICT')
  }

  private checkPublication(runId: WorkflowRunId, run: Run, intent: NonNullable<Run['publicationIntent']>, expectedId?: string) {
    const { nodeId, revision, leaseGeneration, sandboxSiblings } = intent
    const files = [intent, ...(sandboxSiblings ?? [])]
    const pending = this.db.prepare(`SELECT 1 FROM workflow_artifacts WHERE run_id=? AND artifact_id=? AND node_id=?
      AND staged_path=? AND target_path=? AND sha256=? AND revision=? AND lease_generation=?
      AND publication_state='intent_recorded'`)
    if (run.revision !== revision || run.leaseGeneration < leaseGeneration ||
      (expectedId !== undefined && run.leaseGeneration !== leaseGeneration) ||
      files.some(file => !pending.get(runId, file.artifactId, nodeId, file.stagedPath, file.targetPath, file.sha256,
        revision, leaseGeneration))) {
      throw new WorkflowRunError('PUBLICATION_CONFLICT')
    }
  }

  private settlePublication(runId: WorkflowRunId, fence: WorkflowFence, expectedId?: string, claim?: ReceiptClaim) {
    const observed = this.readRun(runId).publicationIntent
    const pending = observed && (expectedId === undefined || expectedId === observed.artifactId) ? observed : null
    const temporary = pending && this.approved(runId, fence, (run) => {
      if (!isDeepStrictEqual(run.publicationIntent, pending)) throw new WorkflowRunError('PUBLICATION_CONFLICT')
      this.checkPublication(runId, run, pending, expectedId)
      return pending.sandboxSiblings ? undefined : reserveCopy(pending)
    })
    const targets = pending?.sandboxSiblings && [pending, ...pending.sandboxSiblings].map(file => measurePublication(file.targetPath))
    const publish = pending && temporary ? preparePublication(pending, temporary) : undefined
    return this.approved(runId, fence, (run, compiled) => {
      const intent = run.publicationIntent
      if (expectedId !== undefined && intent?.artifactId !== expectedId) {
        const row = this.db.prepare('SELECT publication_state FROM workflow_artifacts WHERE run_id=? AND artifact_id=?')
          .get(runId, expectedId)
        if (row?.publication_state === 'published') return 'published'
        throw new WorkflowRunError('PUBLICATION_CONFLICT')
      }
      if (!intent) return null
      if (!isDeepStrictEqual(intent, observed)) throw new WorkflowRunError('PUBLICATION_CONFLICT')
      this.checkPublication(runId, run, intent, expectedId)
      const { nodeId, revision, leaseGeneration, sandboxSiblings } = intent
      const files = [intent, ...(sandboxSiblings ?? [])]
      // The sandbox alone owns its exclusive rename and cleanup. Recovery never copies a partial directory.
      const confirmed: WorkflowStepReceipt['outputArtifacts'] = []
      const state = sandboxSiblings === undefined ? publish?.() : files.every((file, index) => {
        const identity = targets?.[index]?.()
        if (!identity || identity.sha256 !== file.sha256) return false
        confirmed.push({ path: file.artifactPath ?? file.targetPath, ...identity, publicationState: 'published' })
        return true
      }) ? 'published' : 'rolled_back'
      if (!state) throw new WorkflowRunError('PUBLICATION_CONFLICT')
      const update = this.db.prepare('UPDATE workflow_artifacts SET publication_state=?,updated_at=? WHERE artifact_id=?')
      for (const file of files) update.run(state, Date.now(), file.artifactId)
      // A recovered rename alone cannot establish which invocation produced a verified result.
      if (state === 'published' && claim) {
        if (claim.stepId !== nodeId || claim.runId !== runId || claim.revision !== revision ||
          claim.metadata.leaseGeneration !== leaseGeneration) throw new WorkflowRunError('PUBLICATION_CONFLICT')
        persistReceipt(this.db, claim, confirmed)
      }
      if (expectedId === undefined) this.settleInterrupted(runId, compiled)
      this.db.prepare('UPDATE workflow_runs SET publication_intent_json=NULL WHERE run_id=?').run(runId)
      this.db.prepare('UPDATE workflow_nodes SET publication_intent_json=NULL WHERE run_id=? AND node_id=?').run(runId, nodeId)
      return state
    })
  }

  /**
   * Record a durable intent before publishing the authorized file.
   * @param runId - Approved workflow.
   * @param request - Host-authorized publication and current counters.
   * @returns Published artifact ID. Reconcile a pending intent after an interrupted write.
   */
  publishArtifact(runId: WorkflowRunId, request: Parameters<GisWorkflowStore['recordPublicationIntent']>[1]): string {
    const id = this.recordPublicationIntent(runId, request)
    if (this.settlePublication(runId, request, id) !== 'published') throw new WorkflowRunError('PUBLICATION_CONFLICT')
    return id
  }
}
