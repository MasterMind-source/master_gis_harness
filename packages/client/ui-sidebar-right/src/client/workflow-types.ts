/** JSON view and command types for a Session's Workflow tab. */
import type { GisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type {
  WorkflowComparison, WorkflowDraft, WorkflowParameterFieldView, WorkflowRemoteNodeEvidencePage,
  WorkflowRemoteNodeEvidenceRequest, WorkflowRemoteRunSummary,
} from '@deepseek-ai/dsh-schedule/workflow-types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Stable identifier of a particular Workflow execution. */
export type WorkflowRunId = Branded<'WorkflowRunId'>
/** Stable identifier of the Workflow whose revision was bound to the run. */
export type WorkflowId = Branded<'WorkflowId'>
/** Node identity within a Workflow graph. */
export type WorkflowNodeId = Branded<'WorkflowNodeId'>
/** Artifact identity within a run. */
export type WorkflowArtifactId = Branded<'WorkflowArtifactId'>
/** Sample identity within a run. */
export type WorkflowSampleId = Branded<'WorkflowSampleId'>

/** Structured evidence received over Remote. */
export type WorkflowJson = null | boolean | number | string | readonly WorkflowJson[] | {
  readonly [key: string]: WorkflowJson
}

/** The Host's current run lifecycle state. */
export type WorkflowRunState = 'draft' | 'awaiting_approval' | 'approved' | 'running' | 'paused' |
  'completed' | 'failed' | 'cancelled' | 'quarantined'

/** Full digests of the four inputs bound by approval. */
export interface WorkflowApprovalDigests {
  readonly graphDigest: string
  readonly paramsDigest: string
  readonly assetSnapshotDigest: string
  readonly budgetDigest: string
}

/** Run identity, revision, lease generation, and approval status. */
export interface WorkflowRunSummary extends WorkflowApprovalDigests {
  readonly runId: WorkflowRunId
  readonly workflowId: WorkflowId
  readonly name: string
  readonly revision: number
  readonly leaseGeneration: number
  readonly state: WorkflowRunState
  readonly approvedBy?: string
  readonly approvedAt?: string
}

/** Polling metadata, with the Host's checkpoint and receipt version. */
export type WorkflowRunSummaryView = Omit<WorkflowRemoteRunSummary, 'runId' | 'workflowId' | 'nodes'> & {
  readonly runId: WorkflowRunId
  readonly workflowId: WorkflowId
  readonly nodes: readonly (Omit<WorkflowRemoteRunSummary['nodes'][number], 'nodeId'> & { readonly nodeId: WorkflowNodeId })[]
}

/** Page selection for the current checkpoints or the remaining receipt ledger. */
export type WorkflowNodeEvidenceRequest = WorkflowRemoteNodeEvidenceRequest

/** Receipt statuses, verified facts and artifact evidence for the selected node. */
export type WorkflowNodeEvidencePageView = Omit<WorkflowRemoteNodeEvidencePage, 'runId' | 'nodeId'> & {
  readonly runId: WorkflowRunId
  readonly nodeId: WorkflowNodeId
}

/** Facts recorded with snapshot checkpoints. Receipt details are read separately. */
export interface WorkflowVerifiedFactsView {
  readonly facts: WorkflowJson
  readonly sources: readonly ('content' | 'value')[]
}

/** Node and latest attempt in the current run. The Host owns the kind and state codes. */
export interface WorkflowNodeView {
  readonly nodeId: WorkflowNodeId
  readonly label?: string
  readonly toolName: string
  readonly kind: string
  readonly state: string
  readonly dirty: boolean
  readonly invalidationReasons?: readonly string[]
  readonly attempt: number
  readonly verified: boolean
  readonly diagnostic?: string
  readonly verifiedFacts?: WorkflowVerifiedFactsView
  readonly fanOutProgress?: {
    readonly completed: number
    readonly total: number
    readonly succeeded: number
    readonly reused: number
    readonly skipped: number
    readonly failed: number
    readonly aborted: number
    readonly running: number
    readonly pending: number
  }
  /** Only the verified numeric summary and coverage flags of a completed reduction. */
  readonly reduction?: Partial<Record<'completedCount' | 'skippedCount' | 'min' | 'mean' | 'median' | 'max', number>>
    & Partial<Record<'sampled' | 'truncated' | 'chartTruncated', boolean>>
}

/** Intermediate artifact and its current publication state. */
export interface WorkflowArtifactView {
  readonly artifactId: WorkflowArtifactId
  readonly nodeId: WorkflowNodeId
  readonly sampleId?: WorkflowSampleId
  readonly artifactPath: string
  readonly sha256: string
  readonly mimeType?: string
  readonly publicationState: 'reported' | 'staged' | 'intent_recorded' | 'published' | 'rolled_back'
  readonly metadata?: WorkflowJson
}

/** Current fan-out sample status as reported by the Host. */
export interface WorkflowSampleView {
  readonly sampleId: WorkflowSampleId
  readonly nodeId: WorkflowNodeId
  readonly state: string
}

/** Visible data and spatial declarations of a Workflow port. */
export interface WorkflowCanvasPort {
  readonly name: string
  readonly dataType: string
  readonly crs: string
  readonly unit: string
}

/** Tool property projected for the current Session. Defaults are display hints. */
export type WorkflowParameterField = Readonly<WorkflowParameterFieldView>

/** Directed port groups for one node. */
export interface WorkflowCanvasPorts {
  readonly nodeId: string
  readonly inputs: readonly WorkflowCanvasPort[]
  readonly outputs: readonly WorkflowCanvasPort[]
  readonly parameterFields?: readonly WorkflowParameterField[]
}

/** A successful Host compile of draft metadata. Saving measures the referenced files separately. */
export interface WorkflowDraftPreview extends WorkflowApprovalDigests {
  readonly revision: number
  readonly dirtyNodes: readonly { nodeId: string; status: 'dirty' | 'clean'; invalidationReasons: readonly string[] }[]
  readonly ports: readonly WorkflowCanvasPorts[]
}

/** The revision and lease the operator actually reviewed before submitting a command. */
export interface WorkflowObservedRun {
  readonly revision: number
  readonly leaseGeneration: number
}

/** One run's current view. Nodes arrive in topological order. */
export interface WorkflowRunSnapshotView extends WorkflowRunSummary {
  readonly displayReason?: { readonly en: string; readonly zh: string }
  readonly workflow?: GisWorkflowV2
  readonly ports?: readonly WorkflowCanvasPorts[]
  readonly queued?: boolean
  readonly nodes: readonly WorkflowNodeView[]
  readonly samples: readonly WorkflowSampleView[]
  readonly artifacts: readonly WorkflowArtifactView[]
}

/** Sandbox isolation tier reported by the hardware probe. */
export type WorkflowIsolationTier = 'unavailable' | 'cpu_only' | 'shared_soft' | 'exclusive_uuid' | 'hw_mig'

/** Detection and sandbox verification for one compute backend. */
export interface WorkflowBackendStatusView {
  readonly detected: boolean
  readonly runnableInSandbox: boolean
  readonly isolationTier: WorkflowIsolationTier
}

/** Hardware probe and ResourceBroker reservations, including leases held in quarantine. */
export interface WorkflowHardwareStatusView {
  readonly backends: Readonly<Record<'cuda' | 'rocm' | 'mps' | 'cpu', WorkflowBackendStatusView>>
  readonly activeLeases: {
    readonly count: number
    readonly cpuThreads: number
    readonly ramMiB: number
  } | null
  readonly quarantinedGpuUuids: readonly string[]
}

/** Host refusals with a dedicated explanation in the Workflow tab. */
export type WorkflowActionErrorCode = 'STALE_REVISION_OR_LEASE' | 'APPROVAL_DIGEST_MISMATCH' |
  'SESSION_BUSY' | 'POLICY_DENIED' | 'GPU_QUARANTINED'

/** A location reported by the Host. CSV line and column numbers are one-based. */
export interface WorkflowDiagnosticLocation {
  readonly nodeId?: string
  readonly file?: string
  readonly row?: number
  readonly column?: number
  readonly field?: string
  readonly key?: 'keyFields'
}

/** Stable code and optional detail from a refused operation or failed request. */
export interface WorkflowFailure {
  readonly ok: false
  readonly code: string
  /** Detail suitable for display to the operator. */
  readonly message?: string | undefined
  readonly diagnostic?: {
    nodeId?: string
    edgeId?: string
    port?: string
    path?: string
    location?: WorkflowDiagnosticLocation
    conflict?: WorkflowDiagnosticLocation
  }
}

/** Business result carried by a Workflow Remote call. */
export type WorkflowReply<T> = {
  readonly ok: true
  readonly value: T
} | WorkflowFailure

/** Structural Typert reply for a Workflow call, including transport failures. */
export type WorkflowRemoteReply<T> = {
  readonly ok: true
  readonly value: WorkflowReply<T>
} | {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message?: string | undefined
  }
}

/** Remote methods within an authorized Session. Commands settle when the Host accepts or refuses them. */
export interface WorkflowRemote {
  /** @returns Run summaries visible to this Session. */
  listRuns(): Promise<WorkflowRemoteReply<readonly WorkflowRunSummary[]>>
  /**
   * @param runId - Selected run.
   * @returns Its versioned polling metadata or refusal.
   */
  getRunSummary(runId: WorkflowRunId): Promise<WorkflowRemoteReply<WorkflowRunSummaryView>>
  /**
   * @param runId - Selected run.
   * @param nodeId - Selected node.
   * @param page - Optional scope, offset and page size.
   * @returns Evidence for the requested page. Restart at offset zero if the page version changes.
   */
  listNodeEvidence(runId: WorkflowRunId, nodeId: WorkflowNodeId, page?: WorkflowNodeEvidenceRequest):
  Promise<WorkflowRemoteReply<WorkflowNodeEvidencePageView>>
  /**
   * @param runId - Selected run.
   * @returns Its current snapshot or refusal.
   */
  getRunSnapshot(runId: WorkflowRunId): Promise<WorkflowRemoteReply<WorkflowRunSnapshotView>>
  /** @returns Current hardware and broker status or refusal. */
  getHardwareStatus(): Promise<WorkflowRemoteReply<WorkflowHardwareStatusView>>
  /**
   * @param runId - Selected run.
   * @param digests - The four full digests displayed for approval.
   * @param observed - Counters shown for review.
   * @returns Approval outcome.
   */
  approveRun(runId: WorkflowRunId, digests: WorkflowApprovalDigests, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
  /**
   * @param runId - Approved run.
   * @param observed - Counters shown for review.
   * @returns Start outcome.
   */
  runWorkflow(runId: WorkflowRunId, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
  /**
   * @param runId - Running workflow.
   * @param observed - Counters shown for review.
   * @returns Pause outcome.
   */
  pauseWorkflow(runId: WorkflowRunId, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
  /**
   * @param runId - Paused run.
   * @param observed - Counters shown for review.
   * @returns Resume outcome.
   */
  resumeWorkflow(runId: WorkflowRunId, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
  /**
   * @param runId - Run selected for cancellation.
   * @param observed - Counters shown for review.
   * @returns Cancellation outcome.
   */
  cancelWorkflow(runId: WorkflowRunId, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
  /**
   * @param runId - Approved or paused run.
   * @param nodeId - Exact node to execute.
   * @param observed - Counters shown for review.
   * @returns Execution outcome.
   */
  runSingleNode(runId: WorkflowRunId, nodeId: WorkflowNodeId, observed: WorkflowObservedRun): Promise<WorkflowRemoteReply<unknown>>
}

/** Session-local operations and optional navigation supplied by the Workflow integration. */
export interface WorkflowPanelController extends WorkflowRemote {
  /**
   * @param runIds - Distinct runs from this Session, with the baseline first.
   * @returns The Host's verified comparison or refusal.
   */
  compareRuns?(runIds: readonly WorkflowRunId[]): Promise<WorkflowRemoteReply<WorkflowComparison>>
  /**
   * @param runIds - Distinct runs from this Session, with the baseline first.
   * @returns The Host's redacted, spreadsheet-safe CSV or refusal.
   */
  exportRunComparison?(runIds: readonly WorkflowRunId[]): Promise<WorkflowRemoteReply<string>>
  /**
   * @param run - Run whose graph was edited.
   * @param workflow - Draft to compile without changing the run.
   * @returns Current diagnostics or a checked dirty-node preview.
   */
  validateDraft?(run: WorkflowRunSnapshotView, workflow: WorkflowDraft): Promise<WorkflowRemoteReply<WorkflowDraftPreview>>
  /**
   * @param run - Run whose graph was edited.
   * @param workflow - Reviewed draft whose referenced file contents the Host must recheck before saving.
   * @returns Committed successor revision.
   */
  saveDraft?(run: WorkflowRunSnapshotView, workflow: WorkflowDraft): Promise<WorkflowRemoteReply<number>>
  /** @param artifact - Exact intermediate artifact selected for workspace preview. */
  onOpenArtifact?(artifact: WorkflowArtifactView): void | Promise<void>
  /** @param runId - Selected run to open in the canvas. */
  onOpenCanvas?(runId: WorkflowRunId): void | Promise<void>
}

/** The client service that contributes Workflow access to the sidebar. */
export interface WorkflowPanelProvider {
  /** Positive interval in milliseconds between completed reads while a pane is mounted. */
  readonly refreshIntervalMs: number
  /**
   * Bind sidebar actions and reads to the selected Session.
   * @param sessionId - Session owning the sidebar.
   * @returns Session-scoped Workflow operations.
   */
  forSession(sessionId: SessionId): WorkflowPanelController
}
