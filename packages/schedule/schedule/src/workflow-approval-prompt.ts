/** Workflow approval copy for the audit log and localized tool prompt. */
import type { WorkflowApprovalDigests } from '@deepseek-ai/dsh-gis-agent-planning/workflow-types'
import type { WorkflowRemoteSnapshot, WorkflowRunSummary } from './workflow-remote-types.ts'

type DisplayReason = NonNullable<WorkflowRemoteSnapshot['displayReason']>

/** Include the review values inline for tool approvals. The Workflow tab renders them as separate controls.
 * @param run - Persisted values checked against the submitted approval.
 * @param summary - Localized summary of the same revision.
 * @returns Audit reason and the complete localized prompt.
 */
export function workflowApprovalPrompt(
  run: WorkflowApprovalDigests & Pick<WorkflowRunSummary, 'workflowId' | 'revision' | 'leaseGeneration'>,
  summary: DisplayReason,
): { reason: string; displayReason: DisplayReason } {
  const { workflowId, revision, leaseGeneration, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
  const evidence = [
    `revision ${revision} · leaseGeneration ${leaseGeneration}`,
    `graphDigest ${graphDigest}`,
    `paramsDigest ${paramsDigest}`,
    `assetSnapshotDigest ${assetSnapshotDigest}`,
    `budgetDigest ${budgetDigest}`,
  ].join('\n')
  return {
    reason: `Approve GIS workflow ${workflowId} revision ${revision}, lease generation ${leaseGeneration}? ` +
      `Graph ${graphDigest}. Parameters ${paramsDigest}. Assets ${assetSnapshotDigest}. Budget ${budgetDigest}.`,
    displayReason: { en: `${summary.en}\n${evidence}`, zh: `${summary.zh}\n${evidence}` },
  }
}
