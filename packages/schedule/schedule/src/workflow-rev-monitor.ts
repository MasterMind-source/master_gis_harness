/** Fenced admission for model-authored workflow proposals and trusted fault observations. */
import { isWorkflowHardFault, workflowHardFaults, WorkflowValidationError } from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'
import { MAX_AI_PROPOSALS, GisWorkflowStore, WorkflowRunError, type WorkflowFence, type WorkflowRunId, type WorkflowSnapshot } from './workflow-store.ts'

const proposal = z.strictObject({ workflow: z.unknown(), rationale: z.string().trim().min(1).max(2048) })
const fault = z.enum(workflowHardFaults)

/** One observation may carry a proposal alongside a higher-priority execution fault. */
export interface WorkflowRevObservation {
  readonly hardFault?: z.infer<typeof fault>
  readonly proposal?: { readonly workflow: unknown; readonly rationale: string }
}

/** Outcome of evaluating one observation against the last observed revision and lease. */
export type WorkflowRevDecision =
  | { kind: 'hard_fault'; code: z.infer<typeof fault>; persisted: boolean }
  | { kind: 'continued' | 'approval_gate'; snapshot: WorkflowSnapshot }

/** No proposal can consume capacity or change a revision after a hard fault. */
export class WorkflowRevMonitor {
  private readonly maxProposals: number

  /** @param store - Durable transaction owner, or the running driver when it owns cancellation.
   * @param maxProposals - Maximum accepted proposals over the entire life of each run.
   */
  constructor(private readonly store: GisWorkflowStore, maxProposals = MAX_AI_PROPOSALS) {
    this.maxProposals = z.int().nonnegative().max(MAX_AI_PROPOSALS).parse(maxProposals)
  }

  /** Prioritize a trusted fault and otherwise admit one bounded proposal through the revision CAS.
   * @param runId - Run being observed.
   * @param fence - Revision and lease on which the observation was made.
   * @param observation - Trusted fault and/or model-authored intent.
   * @returns Hard-fault report or committed successor snapshot.
   */
  review(runId: WorkflowRunId, fence: WorkflowFence, observation: WorkflowRevObservation): WorkflowRevDecision {
    if (observation.hardFault !== undefined) {
      const code = fault.parse(observation.hardFault)
      try {
        const persisted = this.store.haltForHardFault(runId, fence, code)
        return { kind: 'hard_fault', code, persisted }
      } catch (error) {
        if (!(error instanceof WorkflowRunError) || error.code !== 'STALE_REVISION_OR_LEASE') throw error
        return { kind: 'hard_fault', code: 'STALE_REVISION_OR_LEASE', persisted: false }
      }
    }
    const checked = proposal.safeParse(observation.proposal)
    if (!checked.success) {
      throw new WorkflowValidationError({ code: 'INVALID_WORKFLOW', path: checked.error.issues[0]?.path.join('.') ?? '' })
    }
    const { workflow, rationale } = checked.data
    try {
      this.store.updateWorkflowRevision(runId, workflow, { ...fence, preserveApprovalIfSafe: true,
        monitor: { maxProposals: Math.min(this.maxProposals, MAX_AI_PROPOSALS), rationale } })
    } catch (error) {
      if (!(error instanceof WorkflowRunError) || !isWorkflowHardFault(error.code)) throw error
      return { kind: 'hard_fault', code: error.code, persisted: error.code !== 'STALE_REVISION_OR_LEASE' }
    }
    const snapshot = this.store.getRunSnapshot(runId)
    return { kind: snapshot.run.approvalId ? 'continued' : 'approval_gate', snapshot }
  }
}
