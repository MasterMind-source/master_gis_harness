/** Hold uncompiled drafts for live Agents and fence their authoring handoffs. */
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalHash } from './canonical.ts'
import type { GapPlanningGuidance } from './gap-planning.ts'
import { workflowExtensionTool } from './workflow-contracts.ts'
import {
  workflowCreationBackfillRequest, type SessionWorkflowDraftIdentity, type WorkflowCreationBackfill, type WorkflowCreationHandoff,
} from './workflow-dag-contract.ts'
import { freezeWorkflowExtension } from './workflow-extension.ts'
import type { WorkflowExtensionConfig } from './workflow-extension-store.ts'
import { gisWorkflowV2Schema, type GisWorkflowV2 } from './workflow-schema.ts'

type Draft = {
  identity: SessionWorkflowDraftIdentity
  workflow: GisWorkflowV2
  pending?: WorkflowCreationHandoff
}

const remedies = {
  STALE_WORKFLOW_DRAFT: 'Request authoring with the identity returned by the latest Session draft save.',
  STALE_CREATION_HANDOFF: 'Use the authoring request attached to the current draft.',
  CREATION_MODE_NOT_ELIGIBLE: 'Creation mode requires a confirmed missing capability.',
  INVALID_CREATION_TARGET: 'Select an enabled extension tool node awaiting its first snapshot binding.',
}

/** Refusal before the Host creates a workflow run from a draft. */
export class SessionWorkflowDraftError extends Error {
  /** @param code - Stable refusal category for the trusted Host caller. */
  constructor(readonly code: keyof typeof remedies) {
    super(remedies[code])
    this.name = 'SessionWorkflowDraftError'
  }
}

function creationNode(workflow: GisWorkflowV2, nodeId: string) {
  const [node, duplicate] = workflow.nodes.filter(candidate => candidate.nodeId === nodeId)
  if (duplicate || node?.kind !== 'tool' || node.enabled === false || node.extensionBinding ||
    !workflowExtensionTool(node.toolName, node.params)) {
    throw new SessionWorkflowDraftError('INVALID_CREATION_TARGET')
  }
  return node
}

/** One in-memory workflow draft and pending authoring request per live Agent instance. */
export class SessionWorkflowDrafts {
  private readonly drafts = new WeakMap<Agent, Draft>()

  private current(owner: Agent, expected: Pick<WorkflowCreationBackfill, 'draftId' | 'draftRevisionDigest'>): Draft {
    const draft = this.drafts.get(owner)
    if (draft?.identity.draftId !== expected.draftId || draft.identity.draftRevisionDigest !== expected.draftRevisionDigest) {
      throw new SessionWorkflowDraftError('STALE_WORKFLOW_DRAFT')
    }
    return draft
  }

  /**
   * Keep a structural copy of workflow intent without compiling or resolving extensions.
   * @param owner - Live Agent owning the draft.
   * @param input - Proposed workflow document.
   * @param expected - Exact identity when editing. Omit to start a fresh draft for the owner.
   * @returns Draft identity. A content edit invalidates its pending authoring request.
   */
  save(owner: Agent, input: unknown, expected?: SessionWorkflowDraftIdentity): SessionWorkflowDraftIdentity {
    const prior = expected && this.current(owner, expected)
    const workflow = gisWorkflowV2Schema.parse(input)
    const draftRevisionDigest = canonicalHash(workflow)
    if (prior?.identity.draftRevisionDigest === draftRevisionDigest) return prior.identity
    const draftId = prior?.identity.draftId ?? randomUUID() as SessionWorkflowDraftIdentity['draftId']
    const identity = Object.freeze({ draftId, draftRevisionDigest })
    this.drafts.set(owner, { identity, workflow })
    return identity
  }

  /**
   * Attach a pending request without granting authoring permissions.
   * @param owner - Live Agent owning the draft.
   * @param expected - Exact draft version assessed by discovery.
   * @param nodeId - Extension tool node waiting for the capability.
   * @param guidance - Fresh advice returned by planCapabilityGap in the owner's scope.
   * @returns Request for independent authoring. Each accepted request replaces the previous one.
   */
  requestCreation(owner: Agent, expected: SessionWorkflowDraftIdentity, nodeId: string,
    guidance: GapPlanningGuidance): WorkflowCreationHandoff {
    const draft = this.current(owner, expected)
    if (guidance.action !== 'request-creation-mode') throw new SessionWorkflowDraftError('CREATION_MODE_NOT_ELIGIBLE')
    creationNode(draft.workflow, nodeId)
    const pending = Object.freeze({ ...draft.identity, nodeId, capability: guidance.capability,
      handoffId: randomUUID() as WorkflowCreationHandoff['handoffId'] })
    draft.pending = pending
    return pending
  }

  /**
   * Bind authoring's exact active snapshot to a copy of the current draft.
   * @param owner - Live Agent owning the pending request.
   * @param input - Authoring result carrying the pending handoff and signed snapshot pins.
   * @param extensions - Trusted Host extension store and verification configuration.
   * @returns Workflow for validation and preparation, with a commit function for synchronous run creation.
   * The commit rechecks the draft, handoff and live snapshot before persisting. It consumes the draft after success.
   */
  prepareBackfill(owner: Agent, input: WorkflowCreationBackfill, extensions: WorkflowExtensionConfig | undefined):
  { workflow: GisWorkflowV2; commit: <T>(create: () => T) => T } {
    const request = workflowCreationBackfillRequest.parse(input)
    const draft = this.current(owner, request)
    const pending = draft.pending
    if (pending?.handoffId !== request.handoffId) throw new SessionWorkflowDraftError('STALE_CREATION_HANDOFF')
    const workflow = structuredClone(draft.workflow)
    const node = creationNode(workflow, pending.nodeId)
    const boundInput = workflow.edges.some(edge => edge.toNodeId === node.nodeId && edge.toPort === 'input_path')
    const { snapshotId, manifestDigest } = request
    freezeWorkflowExtension(node, extensions, false, boundInput, undefined, { snapshotId, manifestDigest, capability: pending.capability })
    return { workflow, commit: <T>(create: () => T): T => {
      if (this.current(owner, request).pending !== pending) throw new SessionWorkflowDraftError('STALE_CREATION_HANDOFF')
      freezeWorkflowExtension(node, extensions, true, boundInput, 'execution')
      const run = create()
      this.drafts.delete(owner)
      return run
    } }
  }
}
