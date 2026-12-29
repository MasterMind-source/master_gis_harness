/** Typed operations shared by the workflow tools and the Host scheduler. */
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { WorkflowSchemaValidationError } from './workflow-diagnostics.ts'
import { gisWorkflowV2Schema, type GisWorkflowV2 } from './workflow-schema.ts'

export { reportWorkflowSchemaValidation, WorkflowSchemaValidationError } from './workflow-diagnostics.ts'

const id = z.string().min(1)
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const run = { runId: z.uuidv4() }
const fence = { ...run, expectedRevision: z.int().positive(), expectedLeaseGeneration: z.int().nonnegative() }
const importOptions = gisWorkflowV2Schema.pick({ workflowId: true, name: true, assetSnapshotDigest: true, budget: true })
  .extend({ declarations: z.record(id, z.strictObject({ declaredCrs: id, declaredUnit: id })).optional() })

/** Input validation shared by the native tools and Remote Host. */
export const workflowDagRequests = {
  create: z.strictObject({ workflow: z.json() }),
  validate: z.strictObject({ workflow: z.json(), runId: run.runId.optional() }),
  import_v1: z.strictObject({ workflow: z.json(), options: importOptions }),
  approve: z.strictObject({
    ...fence, graphDigest: digest, paramsDigest: digest, assetSnapshotDigest: z.union([digest, z.literal('none')]),
    budgetDigest: digest,
  }),
  run: z.strictObject(fence),
  run_node: z.strictObject({ ...fence, nodeId: id }),
  control: z.strictObject({ ...fence, action: z.enum(['pause', 'resume', 'cancel']) }),
  propose_revision: z.strictObject({ ...fence, workflow: z.json(), rationale: z.string().trim().min(1).max(2048) }),
  status: z.strictObject(run),
}

/**
 * Decode an authored v2 document before compiling it.
 * @param input - Workflow JSON from a tool, editor or local caller.
 * @returns The validated workflow. Throws WorkflowSchemaValidationError with safe field and document hints.
 */
export function parseWorkflowV2(input: unknown): GisWorkflowV2 {
  const parsed = gisWorkflowV2Schema.safeParse(input)
  if (!parsed.success) throw new WorkflowSchemaValidationError(parsed.error.issues, 'v2')
  return parsed.data
}

/** Native workflow operation names without the GIS namespace. */
export type WorkflowDagAction = keyof typeof workflowDagRequests
/** Validated arguments of a single workflow tool. */
export type WorkflowDagInput<K extends WorkflowDagAction> = z.output<(typeof workflowDagRequests)[K]>

/** Committed scheduler readback or structured refusal rendered in a workflow receipt. */
export type WorkflowDagResult = { ok: boolean; readback: Record<string, z.output<ReturnType<typeof z.json>>> }

/** Schema-indexed tools that use the validated input for their own action. */
export type WorkflowDagOperations = {
  [K in WorkflowDagAction]: (input: WorkflowDagInput<K>, execution: ToolRunContext) => Promise<WorkflowDagResult>
}

/** The scheduling provider invoked by workflow tools with their real Session and cancellation. */
export interface WorkflowDagTools extends WorkflowDagOperations {}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session-scoped operations supplied by the workflow Host. */
    gisWorkflowDagTools: WorkflowDagTools
  }
}

/** Fenced human-authored draft arguments for preview and commit. */
export const workflowDraftRequest = z.strictObject({ ...fence, workflow: z.json() })

const sessionDraftIdentity = z.strictObject({ draftId: z.uuidv4().brand<'WorkflowDraftId'>(), draftRevisionDigest: digest })
const handoffId = z.uuidv4().brand<'WorkflowCreationHandoffId'>()

/** Identity and exact content version of an uncompiled workflow in a live Session. */
export type SessionWorkflowDraftIdentity = Readonly<z.output<typeof sessionDraftIdentity>>

/** Pending authoring request for one node of a Session draft. */
export type WorkflowCreationHandoff = SessionWorkflowDraftIdentity & Readonly<{
  handoffId: z.output<typeof handoffId>
  nodeId: string
  capability: string
}>

/** Identifiers returned from independently authorized authoring after approval and activation. */
export const workflowCreationBackfillRequest = sessionDraftIdentity.extend({ handoffId, snapshotId: digest, manifestDigest: digest })

/** Serialized authoring result accepted by the trusted workflow Host. */
export type WorkflowCreationBackfill = z.input<typeof workflowCreationBackfillRequest>
