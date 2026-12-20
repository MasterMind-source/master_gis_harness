/** Workflow intent and approval data shared by the Host and authenticated clients. */
export type { GisWorkflowV2, WorkflowEdgeV2, WorkflowExtensionBinding, WorkflowNodeV2 } from './workflow-schema.ts'

/** The four identities required for approval of a compiled workflow. */
export interface WorkflowApprovalDigests {
  readonly graphDigest: string
  readonly paramsDigest: string
  readonly assetSnapshotDigest: string
  readonly budgetDigest: string
}

/** Changes or missing completion evidence that require recomputing a node. */
export type WorkflowInvalidationReason = 'params_changed' | 'upstream_dirty' | 'asset_snapshot_changed'
  | 'edge_changed' | 'contract_changed' | 'node_added' | 'node_changed' | 'completion_missing' | 'completion_mismatch'

/** Reuse decision for one node in the next workflow revision. */
export interface WorkflowNodeInvalidation {
  nodeId: string
  status: 'clean' | 'dirty'
  nodeFingerprint: string
  invalidationReasons: WorkflowInvalidationReason[]
}
