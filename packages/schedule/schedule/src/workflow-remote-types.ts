/** Serializable, Session-owned readback for the GIS workflow editor. */
import type {
  GisWorkflowV2, WorkflowApprovalDigests, WorkflowNodeInvalidation, WorkflowNodeV2,
} from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { HardwareGuidance } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** Public run identity is independent of the experiment and filesystem names. */
export interface TrainingRun {
  runId: string
  kind: 'cpu' | 'gpu'
  model: 'reviewed_cpu' | 'linear_binary' | 'yolo_detect' | 'yolo11' | 'pytorch_segmentation'
    | 'pytorch_change_detection' | 'pytorch_pixel_regression'
  status: 'active' | 'completed'
  startedAt: number
  finishedAt?: number
}
type TrainingRow = Record<string, number> | { step: number; name: string; value: number }
/** Replace the graph on reset. Otherwise append the rows and retain the cursor, including at EOF. */
export interface TrainingMetrics {
  rows: TrainingRow[]
  cursor: string
  reset: boolean
  more: boolean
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
  outputArtifacts: {
    path: string
    sha256: string
    sizeBytes: number | null
    publicationState: 'reported' | 'published'
  }[]
}

/** Persisted run state used to enable operator actions. */
export type WorkflowState = 'awaiting_approval' | 'ready' | 'running' | 'paused' | 'cancelled' | 'failed' | 'completed'

/** Run identity and review counters, without private dispatch state. */
export interface WorkflowRunSummary extends WorkflowApprovalDigests {
  runId: string
  workflowId: string
  name: string
  revision: number
  leaseGeneration: number
  state: WorkflowState
  error: { code: string; kind?: 'hard_fault' | 'approval_gate' | undefined; nodeId?: string | undefined } | null
  approvedBy: string | null
  approvedAt: number | null
  queued: boolean
}

/** Session-owned polling data. The version covers changes to receipt status and digest within one execution. */
export interface WorkflowRemoteRunSummary extends WorkflowApprovalDigests {
  runId: string
  workflowId: string
  revision: number
  leaseGeneration: number
  state: WorkflowState
  fence: WorkflowFence
  version: string
  nodes: { nodeId: string; state: string; attempt: number; verified: boolean; fanOutProgress?: WorkflowFanOutProgress }[]
  queued: boolean
}

/** Current checkpoint evidence by default, or the ledger entries outside those checkpoints. */
export interface WorkflowRemoteNodeEvidenceRequest {
  offset?: number
  limit?: number
  scope?: 'current' | 'history'
}

/** A receipt's relationship to the current checkpoints and its verification result. */
export type WorkflowRemoteReceipt =
  | (WorkflowNodeEvidence & { status: 'current' })
  | {
    status: 'historical' | 'incomplete'
    executionSeq: number
    revision: number
    itemKey: string
    receiptDigest: string
    outputArtifacts: WorkflowNodeEvidence['outputArtifacts']
  }
  | { status: 'verification_failed'; executionSeq: number }

/** A page version is comparable across offsets for the same run, node and scope. */
export interface WorkflowRemoteNodeEvidencePage {
  runId: string
  nodeId: string
  items: WorkflowRemoteReceipt[]
  nextOffset: number | null
  version: string
}

/** Dataset, split and measurement definition shared by one comparison group. */
export type WorkflowComparisonMetric = {
  dataset: string
  split: string
  metric: string
  definition: string
  unit: string
  formulaVersion: string
}

/** One verified measurement and the checkpoint evidence for its value. */
export type WorkflowComparisonObservation = {
  nodeId: string
  itemKey: string
  receiptDigest: string
  sourceField: string
  readbackHash: string
  value: number | boolean
}

/** Measurements for one run and a finite numeric difference from the baseline when available. */
export type WorkflowComparisonCell = {
  runId: string
  observations: WorkflowComparisonObservation[]
  delta: number | null
}

/** Cells follow run order. Groups sharing a metric name are marked incompatible. */
export type WorkflowComparisonRow = WorkflowComparisonMetric & {
  group: number
  incompatible: boolean
  cells: WorkflowComparisonCell[]
}

/** Redacted table of exact metric groups, with numeric deltas relative to the first run when each side has one observation. */
export interface WorkflowComparison {
  runIds: string[]
  rows: WorkflowComparisonRow[]
}

/** Mutually exclusive sample counts for one node. Completed includes successful and reused results. */
export interface WorkflowFanOutProgress {
  total: number
  completed: number
  succeeded: number
  reused: number
  skipped: number
  failed: number
  aborted: number
  running: number
  pending: number
}

/** Live node state and the facts verified by its execution. */
export interface WorkflowRemoteNode {
  nodeId: string
  toolName: string | null
  state: string
  attempt: number
  dirty: boolean
  verified: boolean
  diagnostic: string | null
  fanOutProgress?: WorkflowFanOutProgress
  verifiedFacts: WorkflowRemoteFact[]
}

/** Verified facts retain the tool result surfaces that supplied them. */
export type WorkflowRemoteFact = {
  dataset?: string
  split?: string
  name: string
  value: number | boolean
  unit: string
  definition: string
  formulaVersion: string
  sourceField: string
  readbackHash: string
  sources: ('content' | 'value')[]
}

/** Published workspace-relative artifact reference and its readback digest. */
export interface WorkflowRemoteArtifact {
  artifactId: string
  nodeId: string
  sampleId: string | null
  artifactPath: string
  sha256: string
  mimeType: string | null
  publicationState: 'reported' | 'intent_recorded' | 'published' | 'rolled_back'
  metadata: JsonValue
}

/** A port's type and coordinate policies for the editor. */
export interface WorkflowPortView {
  name: string
  dataType: string
  crs: string
  unit: string
}

/** Tool parameter metadata with JSON Schema constraints carried as JSON. */
export interface WorkflowParameterFieldView {
  name: string
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null' | undefined
  enum?: (string | number | boolean | null)[] | undefined
  const?: string | number | boolean | null | undefined
  description?: string | undefined
  default?: JsonValue | undefined
  required: boolean
  wired: boolean
  frozen: boolean
  constraints?: JsonValue
}

/** The ports and currently admitted parameter fields of one node. */
export interface WorkflowNodePorts {
  nodeId: string
  inputs: WorkflowPortView[]
  outputs: WorkflowPortView[]
  parameterFields?: WorkflowParameterFieldView[]
}

/** The reviewed graph, current counters and evidence exposed through Remote. */
export interface WorkflowRemoteSnapshot {
  displayReason?: { en: string; zh: string }
  run: WorkflowRunSummary & { workflow: GisWorkflowV2 }
  fence: WorkflowFence
  queued: boolean
  nodes: WorkflowRemoteNode[]
  samples: { sampleId: string; nodeId: string; state: string; verifiedFacts: WorkflowRemoteFact[] }[]
  artifacts: WorkflowRemoteArtifact[]
  ports: WorkflowNodePorts[]
}

/** Checks and dirty nodes for a validated draft against the observed revision. */
export interface WorkflowDraftPreview extends WorkflowApprovalDigests {
  revision: number
  removedNodeIds: string[]
  dirtyNodes: WorkflowNodeInvalidation[]
  ports: WorkflowNodePorts[]
}

/** A command fenced by the exact state observed by the operator. */
export interface WorkflowRunRequest extends WorkflowFence {
  runId: string
}

/** The editor accepts JSON parameters before the Host validates the reduction strategy and skip policy. */
export type WorkflowDraftNode = Exclude<WorkflowNodeV2, { kind: 'reduce' }>
  | (Omit<Extract<WorkflowNodeV2, { kind: 'reduce' }>, 'params'> & { params: Record<string, JsonValue> })

/** Editable graph with unvalidated node parameters. Committed snapshots use GisWorkflowV2. */
export type WorkflowDraft = Omit<GisWorkflowV2, 'nodes'> & { nodes: WorkflowDraftNode[] }

/** A human-authored graph draft. The Host parses it with the workflow schema. */
export interface WorkflowDraftRequest extends WorkflowRunRequest {
  workflow: WorkflowDraft
}

/** An authored run submitted for review. */
export interface WorkflowCreateRequest {
  workflow: JsonValue
}

/** Capture both counters before starting work and retain them across every await. */
export interface WorkflowFence {
  readonly expectedRevision: number
  readonly expectedLeaseGeneration: number
}

/** Projected sandbox readiness and aggregate broker reservations. */
export interface WorkflowHardwareStatus {
  backends: HardwareGuidance['backends']
  activeLeases: { count: number; cpuThreads: number; ramMiB: number } | null
  quarantinedGpuUuids: string[]
}

/** Coordinates of a failure the operator can locate in the workflow. */
export interface WorkflowRemoteDiagnostic {
  code: string
  nodeId?: string
  edgeId?: string
  port?: string
  path?: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Machine-readable GIS workflow refusal. */
    'gis-workflow/refused': WorkflowRemoteDiagnostic
  }
}
