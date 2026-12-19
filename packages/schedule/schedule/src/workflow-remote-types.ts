/** Serializable, Session-owned readback for the GIS workflow editor. */
import type {
  GisWorkflowV2, WorkflowApprovalDigests, WorkflowNodeInvalidation,
} from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { HardwareGuidance } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import type {} from '@deepseek-ai/dsh-typert-protocol'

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

/** Live node state and the facts verified by its execution. */
export interface WorkflowRemoteNode {
  nodeId: string
  toolName: string | null
  state: string
  attempt: number
  dirty: boolean
  verified: boolean
  diagnostic: string | null
  verifiedFacts: WorkflowRemoteFact[]
}

/** Verified facts retain the tool result surfaces that supplied them. */
export type WorkflowRemoteFact = {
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

/** The currently available input and output ports of one node. */
export interface WorkflowNodePorts {
  nodeId: string
  inputs: WorkflowPortView[]
  outputs: WorkflowPortView[]
}

/** The reviewed graph, current counters and evidence exposed through Remote. */
export interface WorkflowRemoteSnapshot {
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

/** A human-authored graph draft. The Host parses it with the workflow schema. */
export interface WorkflowDraftRequest extends WorkflowRunRequest {
  workflow: GisWorkflowV2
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
