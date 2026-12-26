/** Model-facing identifiers selected from live Session-owned GIS state. */
import type { Context } from '@deepseek-ai/cordis'
import type { ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { DoctorObservation } from './index.ts'
import { z } from 'zod'

const identifier = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/u)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const state = z.enum(['awaiting_approval', 'ready', 'running', 'paused', 'cancelled', 'failed', 'completed'])
const workflow = z.object({
  runId: identifier,
  state,
  graphDigest: sha256,
  paramsDigest: sha256,
  assetSnapshotDigest: sha256,
  budgetDigest: sha256,
})
const selection = z.object({ version: sha256 })

/** The selection owner's current verified version, without selection contents or credentials. */
export type GisSelectionState = z.infer<typeof selection>

/**
 * Validate the selection identity before admitting details or publishing the version.
 * @param value - live selection-owner response.
 * @returns verified version, or undefined when absent or malformed.
 */
export function selectionVersionOf(value: GisSelectionState | undefined): string | undefined {
  return selection.safeParse(value).data?.version
}

/** IDs and current approval digests supplied by an authorized workflow owner. */
export interface GisWorkflowState extends z.infer<typeof workflow> {
  /** Current verified receipt identities. */
  readonly receiptIds?: readonly string[]
  /** Current published artifact identities. */
  readonly artifactIds?: readonly string[]
}

interface WorkflowHost {
  listRuns(sessionId: SessionId): readonly (z.infer<typeof workflow> & { queued: boolean })[]
  getRunSnapshot(sessionId: SessionId, runId: string): {
    run: z.infer<typeof workflow>
    artifacts: readonly { artifactId: string; publicationState: string }[]
  }
  exportRunReceipts(sessionId: SessionId, runId: string): { receipts: readonly { receiptDigest: string }[] }
}

/**
 * Read the most recently updated live run, or the latest completed evidence if no run is active.
 * @param ctx - Profile service registry.
 * @param session - Live owner already authorized for GIS context.
 * @returns Current state read through the workflow Host's Session-scoped operations.
 */
export function readWorkflowState(ctx: Context, session: Session): GisWorkflowState | undefined {
  const host = ctx.get('gisWorkflowDag') as WorkflowHost | undefined
  if (!host) return undefined
  const runs = host.listRuns(session.id)
  const current = runs.find(run => run.queued || ['running', 'awaiting_approval', 'ready', 'paused'].includes(run.state))
    ?? runs.find(run => run.state === 'completed')
  if (!current) return undefined
  const { run, artifacts } = host.getRunSnapshot(session.id, current.runId)
  const verified = workflow.parse(run)
  const receipts = run.state === 'completed' ? host.exportRunReceipts(session.id, run.runId).receipts : []
  return { ...verified, receiptIds: receipts.map(receipt => receipt.receiptDigest),
    artifactIds: artifacts.filter(artifact => artifact.publicationState === 'published').map(artifact => artifact.artifactId) }
}

interface StateInput {
  workspace: string
  profile: string
  packs: readonly string[]
  packRevision: string | undefined
  bundleVersion: string | undefined
  activatedTools: string[]
  switched: boolean
  selectionVersion: string | undefined
  workflow: GisWorkflowState | undefined
  omitted: number
  maxReferences: number
  capabilities: DoctorObservation['value']['capabilities']
}

/**
 * Render only explicitly admitted fields within the complete section budget.
 * @param input - Prepared workspace identity and live owner responses.
 * @param maxBytes - UTF-8 limit for the serialized section.
 * @returns Named request state with a truncation or tool-switch hint when applicable.
 */
export function renderRequestState(input: StateInput, maxBytes: number): ContextSnapshotSection {
  const { workspace, profile, packRevision, bundleVersion, switched, selectionVersion } = input
  const scopedWorkflow = workflow.safeParse(input.workflow)
  let omitted = input.omitted
  function bounded(values: readonly string[], schema: typeof identifier) {
    omitted += Math.max(0, values.length - input.maxReferences)
    return values.slice(0, input.maxReferences).filter(value => schema.safeParse(value).success)
  }
  const packs = bounded(input.packs, identifier)
  const activatedTools = bounded(input.activatedTools, identifier)
  const artifactIds = bounded(input.workflow?.artifactIds ?? [], identifier)
  const receiptIds = bounded(input.workflow?.receiptIds ?? [], sha256)
  const capabilities = Object.entries(input.capabilities ?? {})
  const version = selectionVersion === undefined ? undefined : selectionVersionOf({ version: selectionVersion })
  const render = () => ({
    name: 'gis-state',
    text: 'Current GIS state\n' + JSON.stringify({
      workspace, profile: identifier.safeParse(profile).data, packs,
      packRevision: identifier.safeParse(packRevision).data, bundleVersion: identifier.safeParse(bundleVersion).data,
      activatedTools, selectionVersion: version,
      workflow: scopedWorkflow.success ? { ...scopedWorkflow.data, artifactIds, receiptIds } : undefined,
      ...(capabilities.length && { capabilities: Object.fromEntries(capabilities) }),
      ...(switched && { toolGroup: 'changed' }), ...(omitted && { truncated: omitted }),
    }),
  })
  let section = render()
  for (const values of [receiptIds, artifactIds, capabilities, packs, activatedTools]) {
    while (values.length && Buffer.byteLength(JSON.stringify(section)) > maxBytes) {
      values.pop()
      omitted++
      section = render()
    }
  }
  if (Buffer.byteLength(JSON.stringify(section)) <= maxBytes) return section
  return { name: 'gis-state', text: switched ? 'GIS state truncated. Active tool group changed.' : 'GIS state truncated.' }
}
