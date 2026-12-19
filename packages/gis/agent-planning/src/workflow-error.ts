/** Stable Host failures. A post-dispatch failure cannot establish rollback. */
export type WorkflowExecutionCode = 'SESSION_BUSY' | 'SESSION_UNAVAILABLE' | 'INVALID_NODE'
  | 'INVALID_WORKFLOW_CONTRACT' | 'INVALID_BINDINGS' | 'UNADMITTED_PLUGIN' | 'CANCELLED'
  | 'TOOL_FAILED' | 'LOG_FAILED' | WorkflowHardFault

/** A workflow refusal or execution failure with no raw arguments or tool output in its message. */
export class WorkflowExecutionError extends Error {
  /** @param code - Machine-readable disposition.
   * @param options - Original cause for private Host diagnostics.
   */
  constructor(readonly code: WorkflowExecutionCode, options?: ErrorOptions) {
    super(code, options)
    this.name = 'WorkflowExecutionError'
  }
}

/** Faults requiring an immediate stop and operator review. */
export const workflowHardFaults = [
  'STALE_REVISION_OR_LEASE', 'APPROVAL_DIGEST_MISMATCH', 'POLICY_DENIED', 'ACTIVATION_DENIED',
  'GPU_QUARANTINED', 'BUDGET_GPU_DISALLOWED', 'ASSET_SNAPSHOT_DRIFT', 'CONFLICTING_VERIFIED_FACTS', 'UNDECLARED_WORKFLOW_CONTRACT',
] as const

/** Machine identity of a non-retryable workflow fault. */
export type WorkflowHardFault = typeof workflowHardFaults[number]

/**
 * Identify execution errors that require operator review.
 * @param code - Structured failure identity.
 * @returns Whether the monitor must stop before considering any proposal.
 */
export function isWorkflowHardFault(code: string): code is WorkflowHardFault {
  return workflowHardFaults.some(fault => fault === code)
}
