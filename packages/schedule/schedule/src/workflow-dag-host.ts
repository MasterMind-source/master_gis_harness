/** Session-owned workflow RPC and asynchronous dispatch through the guarded Node runner. */
import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileGisWorkflowV2, computeDirtyNodes, gisWorkflowV2Schema, describeWorkflowPorts, lookupWorkflowToolContract,
  WorkflowExecutionError, WorkflowValidationError, workflowDagRequests, workflowDraftRequest,
  projectWorkflowCsvDraft, reportWorkflowValidation, WorkflowCsvDraftError, workflowDiagnosticField, workflowDiagnosticReport,
  SessionWorkflowDrafts, type CompiledGisWorkflowV2, type GapPlanningGuidance, type GisWorkflowV2,
  type SessionWorkflowDraftIdentity, type WorkflowCreationBackfill, type WorkflowCreationHandoff, type WorkflowCsvDraft,
  type WorkflowCsvScan, type WorkflowDagInput, type WorkflowDagResult, type WorkflowDagTools, type WorkflowApprovalDigests,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { ResourceBroker, resourceBrokerPath } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type {} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { workflowDisplayReason, workflowToolApproval } from './workflow-approval.ts'
import { workflowFanOutProgress, type WorkflowBatchSummary } from './workflow-batch-summary.ts'
import { workflowBusinessErrorCodes, type WorkflowBusinessErrorCode } from './workflow-batch-errors.ts'
import { workflowComparisonCsv, workflowComparisonJson, type WorkflowComparison } from './workflow-compare.ts'
import { WorkflowReceiptError, type WorkflowReceiptBundle } from './workflow-receipts.ts'
import { WorkflowRevMonitor, type WorkflowRevDecision, type WorkflowRevObservation } from './workflow-rev-monitor.ts'
import { GisWorkflowRunner } from './workflow-runner.ts'
import { MAX_AI_PROPOSALS, GisWorkflowStore, matchesWorkflowApproval, WorkflowRunError, type WorkflowRunId, type WorkflowSnapshot } from './workflow-store.ts'

import type {
  WorkflowCreateRequest, WorkflowDraftPreview, WorkflowDraftRequest, WorkflowFence, WorkflowHardwareStatus,
  WorkflowNodePorts, WorkflowRemoteSnapshot, WorkflowRunRequest, WorkflowRunSummary,
} from './workflow-remote-types.ts'

/** Deployment-owned workflow database configuration. */
export interface Config {
  readonly databasePath: string
  readonly content?: { maxBytes: number; allowLargeFiles: boolean; timeoutMs: number }
  readonly maxMonitorProposals: number
  readonly refreshIntervalMs: number
  readonly skipBusinessErrors?: WorkflowBusinessErrorCode[]
}

type Run = WorkflowRunRequest
type Job = { runId: WorkflowRunId; cancel: AbortController; done: Promise<void>; runner?: GisWorkflowRunner }
const comparisonRunIds = z.array(workflowDagRequests.status.shape.runId).min(2)
  .refine(ids => new Set(ids).size === ids.length)

// Only ESRCH proves the owner has stopped. UUID-only leases cannot establish that.
function livePeer(ownerId: string | null) {
  const pid = Number(ownerId?.match(/^host:([1-9]\d*):.+$/u)?.[1])
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

function summary(snapshot: WorkflowSnapshot) {
  const { run, nodes, artifacts } = snapshot
  const { runId, workflowId, revision, leaseGeneration, state, graphDigest, paramsDigest, assetSnapshotDigest,
    budgetDigest, approvedBy, error } = run
  return { runId, workflowId, revision, leaseGeneration, state, graphDigest, paramsDigest, assetSnapshotDigest,
    budgetDigest, approvedBy, error: error && { code: error.code, kind: error.kind ?? null, nodeId: error.nodeId ?? null },
    completedNodes: nodes.filter(node => node.state === 'completed').length,
    totalNodes: nodes.length, artifactCount: artifacts.length }
}

function diagnostic(error: unknown) {
  if (error instanceof WorkflowCsvDraftError) return error.report
  if (error instanceof WorkflowValidationError) return reportWorkflowValidation(error)
  if (error instanceof WorkflowRunError || error instanceof WorkflowExecutionError) return workflowDiagnosticReport(error.code)
  if (error instanceof z.ZodError) {
    const field = workflowDiagnosticField(error.issues[0]?.path.join('.'))
    return workflowDiagnosticReport('INVALID_WORKFLOW_REQUEST', field ? { field } : {})
  }
}

function portViews(workflow: GisWorkflowV2): WorkflowNodePorts[] {
  return workflow.nodes.map((node) => {
    const contract = node.kind === 'tool' ? lookupWorkflowToolContract(node.toolName, node.params) : undefined
    const { inputs, outputs } = describeWorkflowPorts(node, contract)
    function view(port: (typeof inputs)[number]) {
      const raw = port.crsFromParam === undefined ? (port.crsPolicy === 'any_declared' ? node.declaredCrs : undefined)
        : port.crsFromParam.split('.').reduce<unknown>((value, key) =>
          value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined,
        node.params)
      const crs = typeof raw === 'number' ? `EPSG:${raw}` : typeof raw === 'string' ? raw : port.crsPolicy
      const unit = port.unitPolicy === 'any_declared' ? node.declaredUnit ?? port.unitPolicy : port.unitPolicy
      return { name: port.name, dataType: port.dataType, crs, unit }
    }
    return { nodeId: node.nodeId, inputs: inputs.map(view), outputs: outputs.map(view) }
  })
}

/** Scheduled execution is bound to the Session which owns each run. */
export default class GisWorkflowDagHost extends TypertRemoteService {
  static inject = ['agents', 'gisAgentPlanning']
  static Config: Schema<Config> = Schema.object({
    databasePath: Schema.string().required(),
    content: Schema.object({
      maxBytes: Schema.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(512 * 2 ** 20),
      allowLargeFiles: Schema.boolean().default(false),
      timeoutMs: Schema.number().step(1).min(1).max(2_147_483_647).default(60_000),
    }),
    maxMonitorProposals: Schema.number().step(1).min(0).max(MAX_AI_PROPOSALS).default(MAX_AI_PROPOSALS),
    skipBusinessErrors: Schema.array(Schema.union(workflowBusinessErrorCodes.map(code => Schema.const(code)))).default([]),
    refreshIntervalMs: Schema.number().step(1).min(1).max(2_147_483_647).default(2000),
  })

  private readonly store: GisWorkflowStore
  private readonly broker: ResourceBroker
  private readonly owner = `host:${process.pid}:${randomUUID()}`
  private readonly jobs = new Map<SessionId, Job>()
  private readonly drafts = new SessionWorkflowDrafts()
  private closed = false
  private readonly stopped = new AbortController()

  /** @param ctx - Host plugin scope.
   * @param config - Private SQLite path, proposal cap and optional batch business skip policy.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'gisWorkflowDag')
    if (!isAbsolute(config.databasePath)) throw new Error('Workflow databasePath must be absolute')
    this.broker = new ResourceBroker(resourceBrokerPath())
    try {
      this.store = new GisWorkflowStore(config.databasePath, ctx.gisAgentPlanning.extensions)
    } catch (error) {
      this.broker.close()
      throw error
    }
    ctx.provide('gisWorkflowDagTools', this.toolOperations())
    ctx.on('webserver/index-inject', (rows) => {
      rows.push({ kind: 'global', name: '__DSH_GIS_WORKFLOW_REFRESH_MS__', value: config.refreshIntervalMs })
    })
    ctx.effect(() => async () => {
      this.closed = true
      this.stopped.abort()
      for (const job of this.jobs.values()) {
        job.cancel.abort()
        job.runner?.abortDispatch(job.runId)
      }
      await Promise.all([...this.jobs.values()].map(job => job.done))
      this.store.close()
      this.broker.close()
    }, 'drain GIS workflows and close storage')
  }

  private access(sessionId: SessionId, rawId: string): WorkflowSnapshot {
    if (this.closed) throw new WorkflowRunError('INVALID_STATE')
    const snapshot = this.store.getRunSnapshot(brandString<WorkflowRunId>(rawId))
    if (snapshot.run.sessionId !== sessionId) throw new WorkflowRunError('RUN_NOT_FOUND')
    return snapshot
  }

  private remote<T>(operation: () => T): T {
    try {
      const value = operation()
      if (value instanceof Promise) return value.catch((error: unknown) => this.remote(() => { throw error })) as T
      return value
    } catch (error) {
      const detail = diagnostic(error)
      if (!detail) throw error
      const { nodeId, edgeId, port, field } = detail.location
      const details = {
        ...detail, ...(nodeId && { nodeId }), ...(edgeId && { edgeId }), ...(port && { port }), ...(field && { path: field }),
      }
      throw new RemoteError('gis-workflow/refused', `${detail.summary} ${detail.remediation}`, details)
    }
  }

  private queued(sessionId: SessionId, runId: string): boolean {
    const job = this.jobs.get(sessionId)
    return job?.runId === runId && !job.runner
  }

  /** Only explicit resume with a confirmed dead PID may take over in-flight work. The job covers idle wait and dispatch. */
  private queue(sessionId: SessionId, input: Run, mode: 'run' | 'resume' | 'single', nodeId?: string) {
    const snapshot = this.access(sessionId, input.runId)
    const { runId, state, approvalId } = snapshot.run
    if (snapshot.fence.expectedRevision !== input.expectedRevision ||
      snapshot.fence.expectedLeaseGeneration !== input.expectedLeaseGeneration) throw new WorkflowRunError('STALE_REVISION_OR_LEASE')
    if (!approvalId) throw new WorkflowRunError('APPROVAL_REQUIRED')
    if (this.jobs.has(sessionId)) throw new WorkflowRunError('INVALID_STATE')
    const recovering = mode === 'resume' && (state === 'running' ||
      (state === 'paused' && snapshot.nodes.some(node => node.state === 'running')))
    if (recovering && livePeer(snapshot.run.ownerId)) {
      throw new WorkflowRunError('INVALID_STATE')
    }
    if (!recovering && state !== 'ready' && !(mode !== 'run' && state === 'paused')) {
      throw new WorkflowRunError('INVALID_STATE')
    }
    if (nodeId !== undefined) {
      const node = snapshot.nodes.find(node => node.nodeId === nodeId)
      if (!node || snapshot.run.workflow.edges.some(edge => edge.toNodeId === nodeId &&
        !snapshot.nodes.some(parent => parent.nodeId === edge.fromNodeId && parent.verified))) {
        throw new WorkflowRunError('NODE_NOT_READY')
      }
    }
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
    const cancel = new AbortController()
    const job: Job = { runId, cancel, done: Promise.resolve().then(async () => {
      const stopped = Promise.withResolvers<void>()
      using _listener = addAbortListener(cancel.signal, () => { stopped.resolve() })
      await Promise.race([agent.whenIdle(), stopped.promise])
      if (cancel.signal.aborted) return
      if (this.ctx.agents.get(sessionId) !== agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
      const runner = job.runner = new GisWorkflowRunner(this.config.databasePath, agent,
        (...args) => this.ctx.gisAgentPlanning.executeWorkflowNode(...args), this.ctx.gisAgentPlanning.extensions, this.config)
      using _abort = addAbortListener(cancel.signal, () => { runner.abortDispatch(runId) })
      try {
        const fence = runner.acquireLease(runId, this.owner, input, { requireIdle: !recovering })
        if (recovering && runner.getRunSnapshot(runId).run.state === 'failed') return
        if (mode === 'single' && nodeId !== undefined) await runner.runSingleNode(runId, nodeId, fence)
        else if (mode === 'resume') await runner.resumeRun(runId, fence)
        else await runner.startRun(runId, fence)
      } finally {
        runner.close()
        delete job.runner
      }
    }).catch((error: unknown) => {
      this.ctx.logger('gis.workflow.run').warn({ runId, code: diagnostic(error)?.code ?? 'EXECUTION_FAILED' })
    }).finally(() => { this.jobs.delete(sessionId) }) }
    this.jobs.set(sessionId, job)
    return { ...summary(snapshot), queued: true as const }
  }

  /** Read execution evidence for a trusted Host consumer without activating the owning Session.
   * @param sessionId - Authorized Session identity.
   * @param runId - Requested workflow run.
   * @returns Verified receipts for this Session’s completed run. Artifact paths still require workspace authorization.
   */
  exportRunReceipts(sessionId: SessionId, runId: string): WorkflowReceiptBundle {
    if (this.closed) throw new WorkflowRunError('INVALID_STATE')
    return this.store.exportRunReceipts(brandString<WorkflowRunId>(runId), sessionId)
  }

  /** Read a terminal batch report for a trusted delivery consumer.
   * @param sessionId - Authorized Session identity.
   * @param runId - Requested workflow run.
   * @returns Per-key outcomes and receipt-backed paths. Reading paths requires workspace authorization.
   */
  exportBatchSummary(sessionId: SessionId, runId: string): WorkflowBatchSummary {
    if (this.closed) throw new WorkflowRunError('INVALID_STATE')
    return this.store.exportBatchSummary(brandString<WorkflowRunId>(runId), sessionId)
  }

  /** Read a verified metric comparison for runs owned by this Session.
   * @param sessionId - Session authorized by the Remote gateway.
   * @param runIds - Distinct run IDs, starting with the numeric delta baseline.
   * @returns Redacted metric groups from a shared read snapshot. Invalid checkpoint evidence refuses the entire comparison.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  compareRuns(sessionId: SessionId, runIds: string[]): WorkflowComparison {
    return this.remote(() => {
      if (this.closed) throw new WorkflowRunError('INVALID_STATE')
      try {
        return this.store.compareRuns(sessionId, comparisonRunIds.parse(runIds).map(id => brandString<WorkflowRunId>(id)))
      } catch (error) {
        if (error instanceof WorkflowReceiptError) {
          throw new RemoteError('gis-workflow/refused', 'Checkpoint verification failed. Review the run evidence before comparing.',
            { code: error.code })
        }
        throw error
      }
    })
  }

  /** Export a redacted comparison from one read snapshot.
   * @param sessionId - Session authorized by the Remote gateway.
   * @param runIds - Distinct run IDs, starting with the numeric delta baseline.
   * @param format - JSON or spreadsheet-safe CSV.
   * @returns Serialized table. The same evidence checks apply as for compareRuns.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  exportRunComparison(sessionId: SessionId, runIds: string[], format: 'json' | 'csv'): string {
    const report = this.compareRuns(sessionId, runIds)
    return format === 'json' ? workflowComparisonJson(report) : workflowComparisonCsv(report)
  }

  /**
   * List runs owned by the authorized Session with their dispatch status.
   * @param sessionId - Session authorized by the Remote gateway.
   * @returns Run inventory restricted to the Session.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  listRuns(sessionId: SessionId): WorkflowRunSummary[] {
    return this.store.listRuns(sessionId).map(run => ({ ...run, queued: this.queued(sessionId, run.runId) }))
  }

  /**
   * Read Host hardware readiness and aggregate reservations across runs.
   * @param sessionId - Session authorized by the Remote gateway.
   * @param signal - Cancellation of the Remote read.
   * @returns Measured sandbox readiness and live shared reservations.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async getHardwareStatus(sessionId: SessionId, signal: AbortSignal): Promise<WorkflowHardwareStatus> {
    if (!sessionId) throw new RemoteError('gis-workflow/refused', 'SESSION_UNAVAILABLE', { code: 'SESSION_UNAVAILABLE' })
    const hardware = await this.ctx.gisHardwareAdvisor.guidance(signal)
    const broker = this.broker.getBrokerSnapshot()
    const activeLeases = broker.leases.reduce((totals, lease) => ({
      count: totals.count + 1, cpuThreads: totals.cpuThreads + lease.cpuThreads, ramMiB: totals.ramMiB + lease.ramMiB,
    }), { count: 0, cpuThreads: 0, ramMiB: 0 })
    return { backends: hardware.backends, activeLeases,
      quarantinedGpuUuids: broker.gpuLeases.quarantinedGpuUuids }
  }

  /**
   * Preview changes against the observed run without saving the draft.
   * @param sessionId - Session owning the previewed run.
   * @param input - Draft and observed revision and lease generation.
   * @returns Validated digests, ports and node reuse preview.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  validateDraft(sessionId: SessionId, input: WorkflowDraftRequest): WorkflowDraftPreview {
    return this.remote(() => {
      const { workflow, ...fence } = workflowDraftRequest.parse(input)
      return this.preview(workflow, this.reviewedRun(sessionId, fence))
    })
  }

  /**
   * Commit a changed draft for fresh approval when the run is inactive.
   * @param sessionId - Session owning the revised run.
   * @param input - Reviewed successor and observed revision and lease generation.
   * @returns Committed counters for the successor awaiting a new approval.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async saveRevision(sessionId: SessionId, input: WorkflowDraftRequest): Promise<WorkflowFence> {
    return this.remote(() => {
      const { workflow, ...fence } = workflowDraftRequest.parse(input)
      const prior = this.reviewedRun(sessionId, fence)
      if (this.jobs.get(sessionId)?.runId === fence.runId) throw new WorkflowRunError('INVALID_STATE')
      return this.withContent(sessionId, workflow, (prepared) => {
        if (this.jobs.get(sessionId)?.runId === fence.runId) throw new WorkflowRunError('INVALID_STATE')
        const compiled = compileGisWorkflowV2(prepared, { extensions: this.ctx.gisAgentPlanning.extensions })
        if (matchesWorkflowApproval(compiled.approvalDigests, prior.run)) throw new WorkflowRunError('INVALID_STATE')
        return this.store.updateWorkflowRevision(prior.run.runId, prepared, { ...fence, requireInactive: true })
      })
    })
  }

  private reviewedRun(sessionId: SessionId, fence: Run) {
    const snapshot = this.access(sessionId, fence.runId)
    if (snapshot.fence.expectedRevision !== fence.expectedRevision ||
      snapshot.fence.expectedLeaseGeneration !== fence.expectedLeaseGeneration) {
      throw new WorkflowRunError('STALE_REVISION_OR_LEASE')
    }
    return snapshot
  }

  private preview(workflow: unknown, prior: WorkflowSnapshot | undefined): WorkflowDraftPreview {
    return this.previewCompiled(this.store.compileDraft(workflow), prior)
  }

  private previewCompiled(next: CompiledGisWorkflowV2, prior: WorkflowSnapshot | undefined): WorkflowDraftPreview {
    const completed = Object.fromEntries((prior?.nodes ?? []).filter(node => node.state === 'completed' && node.verified)
      .map(node => [node.nodeId, node.nodeFingerprint]))
    return { ...next.approvalDigests, revision: next.workflow.revision,
      removedNodeIds: (prior?.nodes ?? []).filter(node => !next.order.includes(node.nodeId)).map(node => node.nodeId),
      dirtyNodes: computeDirtyNodes(prior?.run.workflow ?? next, next, completed,
        { extensions: this.ctx.gisAgentPlanning.extensions, requireFrozenExtensions: true }).map(change => ({ ...change })),
      ports: portViews(next.workflow) }
  }

  /**
   * Generate an unsaved batch draft for a trusted Host caller.
   * @param workflow - Proposed workflow containing the collection input.
   * @param nodeId - Collection input receiving the manifest.
   * @param input - Approved declarations and source CSV tables.
   * @param scan - Complete authorized listing when pairing against workspace files.
   * @returns The projected workflow and metadata-only preview. Creating a run still requires prepared file evidence.
   */
  draftCsvBatch(workflow: unknown, nodeId: string, input: WorkflowCsvDraft, scan?: WorkflowCsvScan):
  { workflow: GisWorkflowV2; preview: WorkflowDraftPreview } {
    return this.remote(() => {
      if (this.closed) throw new WorkflowRunError('INVALID_STATE')
      const draft = gisWorkflowV2Schema.parse(workflow)
      const node = draft.nodes.find(candidate => candidate.nodeId === nodeId)
      if (node?.kind !== 'input') {
        throw new WorkflowCsvDraftError(workflowDiagnosticReport('INVALID_BATCH', { field: 'nodes' }))
      }
      const { manifest, locate } = projectWorkflowCsvDraft(node.nodeId, input, scan)
      node.params.batch = manifest
      try {
        const plan = this.store.compileDraft(draft)
        return { workflow: plan.workflow, preview: this.previewCompiled(plan, undefined) }
      } catch (error) {
        if (error instanceof WorkflowValidationError && error.diagnostic.nodeId === node.nodeId) {
          throw new WorkflowCsvDraftError(reportWorkflowValidation(error, locate))
        }
        throw error
      }
    })
  }

  private draftOwner(agent: Agent): SessionId {
    const sessionId = agent.session.id
    if (this.closed || this.ctx.agents.get(sessionId) !== agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
    return sessionId
  }

  /**
   * Save uncompiled workflow intent in the live Session for a trusted Host caller.
   * @param agent - Owner registered in this Host.
   * @param workflow - Proposed workflow document.
   * @param expected - Current identity for an edit. Omit to replace the owner's draft with a new identity.
   * @returns Exact draft identity for a future authoring request.
   */
  saveSessionDraft(agent: Agent, workflow: unknown, expected?: SessionWorkflowDraftIdentity): SessionWorkflowDraftIdentity {
    this.draftOwner(agent)
    return this.drafts.save(agent, workflow, expected)
  }

  /**
   * Attach authoring advice from the owning Agent's current discovery assessment.
   * @param agent - Live owner of the draft.
   * @param draft - Exact draft identity assessed by discovery.
   * @param nodeId - Extension tool node requiring the missing capability.
   * @param guidance - Advice from planCapabilityGap produced in the owner's scope.
   * @returns Pending handoff. The caller obtains independent authoring authorization before acting on it.
   */
  requestDraftCreation(agent: Agent, draft: SessionWorkflowDraftIdentity, nodeId: string,
    guidance: GapPlanningGuidance): WorkflowCreationHandoff {
    this.draftOwner(agent)
    return this.drafts.requestCreation(agent, draft, nodeId, guidance)
  }

  /**
   * Validate, prepare and create a new run from the independently reviewed extension.
   * @param agent - Original live draft owner, supplied by the trusted Host caller.
   * @param input - Pending handoff identity and exact signed snapshot pins returned by authoring.
   * @param signal - Optional cancellation of preparation and run creation.
   * @returns Run awaiting fresh human approval. Pre-commit failures leave the draft available and create no run.
   * If readback fails after commit, inspect the Session run list.
   */
  async backfillSessionDraft(agent: Agent, input: WorkflowCreationBackfill, signal?: AbortSignal): Promise<WorkflowRemoteSnapshot> {
    const sessionId = this.draftOwner(agent)
    signal?.throwIfAborted()
    const { workflow, commit } = this.drafts.prepareBackfill(agent, input, this.ctx.gisAgentPlanning.extensions)
    this.validate(sessionId, workflow)
    return this.withContent(sessionId, workflow, (prepared) => {
      this.draftOwner(agent)
      signal?.throwIfAborted()
      const runId = commit(() => this.create(sessionId, prepared))
      return this.readback(this.store.getRunSnapshot(runId))
    }, signal)
  }

  /**
   * Read a run and its artifacts only within the owning Session.
   * @param sessionId - Session authorized by the Remote gateway.
   * @param runId - Run owned by the Session.
   * @returns Persisted run and node/sample/artifact readback.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  getRunSnapshot(sessionId: SessionId, runId: string): WorkflowRemoteSnapshot {
    return this.remote(() => {
      const snapshot = this.access(sessionId, workflowDagRequests.status.parse({ runId }).runId)
      return this.readback(snapshot, this.queued(sessionId, runId))
    })
  }

  private readback(snapshot: WorkflowSnapshot, queued = false): WorkflowRemoteSnapshot {
    const { run, fence } = snapshot
    const { workflow, approvedAt, error } = run
    const { runId, workflowId, revision, leaseGeneration, state, graphDigest, paramsDigest, assetSnapshotDigest,
      budgetDigest, approvedBy } = run
    const progress = workflowFanOutProgress(snapshot)
    return {
      ...(state === 'awaiting_approval' && { displayReason: workflowDisplayReason(run, progress) }),
      run: { runId, workflowId, revision, leaseGeneration, state, graphDigest, paramsDigest, assetSnapshotDigest,
        budgetDigest, approvedBy, workflow, name: workflow.name, approvedAt, error, queued },
      fence, queued, ports: portViews(workflow),
      nodes: snapshot.nodes.map(({ nodeId, toolName, state, attempt, dirty, verified, diagnostic, verifiedFacts }) => {
        const fanOutProgress = progress.get(nodeId)
        return { nodeId, toolName, state, attempt, dirty, verified, diagnostic, verifiedFacts, ...(fanOutProgress && { fanOutProgress }) }
      }),
      samples: snapshot.samples.map(({ sampleId, nodeId, state, verifiedFacts }) => ({ sampleId, nodeId, state, verifiedFacts })),
      artifacts: snapshot.artifacts.map(({ artifactId, nodeId, sampleId, artifactPath, sha256, mimeType, publicationState, metadata }) =>
        ({ artifactId, nodeId, sampleId, artifactPath, sha256, mimeType, publicationState, metadata })),
    }
  }

  /**
   * Compile the workflow and persist an unapproved run in this Session.
   * @param sessionId - Session owning the new run.
   * @param input - Decoded GIS workflow document.
   * @returns The run at the human approval gate.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async createRun(sessionId: SessionId, input: WorkflowCreateRequest): Promise<WorkflowRemoteSnapshot> {
    return this.remote(() => this.withContent(sessionId, workflowDagRequests.create.parse(input).workflow,
      workflow => this.readback(this.store.getRunSnapshot(this.create(sessionId, workflow)))))
  }

  /**
   * Record human approval only when all four digests and both counters match.
   * @param sessionId - Reviewed run's owning Session.
   * @param input - Human confirmation of the exact four digests and observed counters.
   * @returns Approved run. Grant this Remote method only to human-approval callers.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  approveRun(sessionId: SessionId, input: WorkflowRunRequest & WorkflowApprovalDigests): WorkflowRemoteSnapshot {
    return this.remote(() => this.readback(this.approve(sessionId, workflowDagRequests.approve.parse(input), 'remote-operator')))
  }

  /**
   * Queue an approved run for dispatch when its Agent becomes idle.
   * @param sessionId - Live Session owning the run.
   * @param input - Approved run and observed counters.
   * @returns Queued status. Poll getRunSnapshot for dispatch and completion.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  startRun(sessionId: SessionId, input: WorkflowRunRequest): { queued: true } {
    return this.remote(() => this.queue(sessionId, workflowDagRequests.run.parse(input), 'run'))
  }

  /**
   * Queue a single node after verifying approval and upstream completion.
   * @param sessionId - Live Session owning the run.
   * @param input - Current counters and selected node with completed dependencies.
   * @returns Queued status.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  runSingleNode(sessionId: SessionId, input: WorkflowRunRequest & { nodeId: string }): { queued: true } {
    const request = workflowDagRequests.run_node
    return this.remote(() => {
      const parsed = request.parse(input)
      return this.queue(sessionId, parsed, 'single', parsed.nodeId)
    })
  }

  /**
   * Pause or cancel a run, or queue it to resume on the owning Agent.
   * @param sessionId - Session owning the run.
   * @param input - Pause, resume or cancel with both observed counters.
   * @returns Committed or queued control status.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  controlRun(sessionId: SessionId, input: WorkflowRunRequest & { action: 'pause' | 'resume' | 'cancel' }): { queued?: true } {
    return this.remote(() => {
      const result = this.control(sessionId, workflowDagRequests.control.parse(input))
      return 'queued' in result ? { queued: true } : {}
    })
  }

  /** @param sessionId - Session owning the monitored run.
   * @param runId - Monitored workflow.
   * @param fence - Counters attached to the observation.
   * @param observation - Trusted execution fault or model proposal.
   * @returns Hard-fault report or a committed revision decision.
   */
  private reviewObservation(sessionId: SessionId, runId: string, fence: WorkflowFence,
    observation: WorkflowRevObservation): WorkflowRevDecision {
    const snapshot = this.access(sessionId, runId)
    const job = this.jobs.get(sessionId)
    const active = job?.runId === runId ? job : undefined
    const monitor = new WorkflowRevMonitor(active?.runner ?? this.store, this.config.maxMonitorProposals)
    const decision = monitor.review(snapshot.run.runId, fence, observation)
    if (active && (decision.kind === 'hard_fault' ? decision.persisted : !active.runner)) active.cancel.abort()
    return decision
  }

  private withContent<T>(sessionId: SessionId, workflow: unknown, commit: (workflow: unknown) => T,
    signal?: AbortSignal, store = this.store): T | Promise<T> {
    const draft = gisWorkflowV2Schema.safeParse(workflow)
    if (!draft.success || !draft.data.nodes.some(node => node.kind === 'input' && node.params.batch)) return commit(workflow)
    const agent = this.ctx.agents.get(sessionId)
    const workspaceRoot = agent?.session.header.cwd
    if (!workspaceRoot) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
    const lifetime = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal
    return store.prepareWorkflow(draft.data, { ...this.config.content, workspaceRoot, signal: lifetime }).then((plan) => {
      lifetime.throwIfAborted()
      if (this.ctx.agents.get(sessionId) !== agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
      return commit(plan.workflow)
    })
  }

  private create(sessionId: SessionId, workflow: unknown) {
    if (this.closed) throw new WorkflowRunError('INVALID_STATE')
    return this.store.createRun(workflow, sessionId)
  }

  private validate(sessionId: SessionId, workflow: unknown, runId?: string) {
    const { ports: _ports, dirtyNodes, ...preview } =
      this.preview(workflow, runId === undefined ? undefined : this.access(sessionId, runId))
    return { ...preview, dirtyNodes: dirtyNodes.map(change => ({ ...change })) }
  }

  private approve(sessionId: SessionId, input: WorkflowDagInput<'approve'>, approvedBy: string) {
    const { runId } = this.access(sessionId, input.runId).run
    this.store.approveRun(runId, { ...input, approvedBy })
    return this.store.getRunSnapshot(runId)
  }

  private control(sessionId: SessionId, input: WorkflowDagInput<'control'>) {
    if (input.action === 'resume') return this.queue(sessionId, input, 'resume')
    const { runId } = this.access(sessionId, input.runId).run
    const job = this.jobs.get(sessionId)
    const active = job?.runId === runId ? job : undefined
    if (input.action === 'pause') this.store.pauseRun(runId, input)
    else {
      const store = active?.runner ?? this.store
      store.cancelRun(runId, input)
      active?.cancel.abort()
    }
    return summary(this.store.getRunSnapshot(runId))
  }

  private async tool<T extends Record<string, z.output<ReturnType<typeof z.json>>>>(
    agent: Agent | undefined, work: (sessionId: SessionId) => T | Promise<T>,
  ): Promise<WorkflowDagResult> {
    try {
      if (!agent || this.closed || this.ctx.agents.get(agent.id) !== agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
      return { ok: true, readback: await work(agent.session.id) }
    } catch (error) {
      const detail = diagnostic(error)
      if (!detail) throw error
      return { ok: false, readback: { diagnostic: { ...detail } } }
    }
  }

  private toolOperations(): WorkflowDagTools {
    return {
      create: (input, { agent, signal }) => this.tool(agent, session =>
        this.withContent(session, input.workflow, workflow => summary(this.store.getRunSnapshot(this.create(session, workflow))), signal)),
      validate: (input, { agent }) => this.tool(agent, session => this.validate(session, input.workflow, input.runId)),
      import_v1: (input, { agent }) => this.tool(agent, (session) => {
        const { declarations, ...options } = input.options
        const runId = this.store.importV1Run(input.workflow, declarations ? { ...options, declarations } : options, session)
        return summary(this.store.getRunSnapshot(runId))
      }),
      approve: (submitted, { agent, callId, name, signal }) => this.tool(agent, async (session) => {
        const input = { ...submitted }
        const snapshot = this.reviewedRun(session, input)
        if (!matchesWorkflowApproval(input, snapshot.run)) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
        if (snapshot.run.state !== 'awaiting_approval') throw new WorkflowRunError('INVALID_STATE')
        const approval = this.ctx.get('approval')
        if (!agent || !approval) throw new WorkflowExecutionError('POLICY_DENIED')
        const { reason, displayReason } = workflowToolApproval(snapshot.run, workflowFanOutProgress(snapshot))
        if (await approval.request({ agent, callId, toolName: name, reason, displayReason, signal }) !== 'allowed-once') {
          throw new WorkflowExecutionError('POLICY_DENIED')
        }
        signal.throwIfAborted()
        return summary(this.approve(session, input, 'session-operator'))
      }),
      run: (input, { agent }) => this.tool(agent, session => this.queue(session, input, 'run')),
      run_node: (input, { agent }) => this.tool(agent, session => this.queue(session, input, 'single', input.nodeId)),
      control: (input, { agent }) => this.tool(agent, session => this.control(session, input)),
      propose_revision: (input, { agent, signal }) => this.tool(agent, (session) => {
        const { workflow, rationale } = input
        this.reviewedRun(session, input)
        const job = this.jobs.get(session)
        return this.withContent(session, workflow, (prepared) => {
          const decision = this.reviewObservation(session, input.runId, input, { proposal: { workflow: prepared, rationale } })
          if (decision.kind === 'hard_fault') throw new WorkflowRunError(decision.code)
          return { ...summary(decision.snapshot), disposition: decision.kind }
        }, signal, job?.runId === input.runId ? job.runner : undefined)
      }),
      status: (input, { agent }) => this.tool(agent, session => ({
        ...summary(this.access(session, input.runId)), queued: this.queued(session, input.runId),
      })),
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session-owned workflow snapshots and Host controls. */
    gisWorkflowDag: GisWorkflowDagHost
  }
}
