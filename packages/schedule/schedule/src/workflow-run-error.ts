/** Refusals shared by the SQLite workflow store and batch dispatch planner. */
import type { WorkflowHardFault } from '@deepseek-ai/dsh-gis-agent-planning'

type Failure = 'RUN_NOT_FOUND' | 'STALE_REVISION_OR_LEASE' | 'APPROVAL_DIGEST_MISMATCH' | 'APPROVAL_REQUIRED'
  | 'INVALID_STATE' | 'INVALID_BINDINGS' | 'UNAVAILABLE_INPUT' | 'BUDGET_EXCEEDED' | 'UNSUPPORTED_FAN_OUT' | 'PUBLICATION_PENDING'
  | 'DUPLICATE_BATCH_KEY' | 'UNMATCHED_BATCH_KEY' | 'AMBIGUOUS_BATCH_OUTPUT'
  | WorkflowHardFault | 'MONITOR_BUDGET_EXHAUSTED' | 'MONITOR_NO_CHANGES'
  | 'PUBLICATION_CONFLICT' | 'UNVERIFIED_RESULT' | 'NODE_NOT_READY'

/** A refused workflow action. Reload the snapshot before deciding whether to continue. */
export class WorkflowRunError extends Error {
  /** @param code - Stable refusal reason. */
  constructor(readonly code: Failure) {
    super(code)
    this.name = 'WorkflowRunError'
  }
}
