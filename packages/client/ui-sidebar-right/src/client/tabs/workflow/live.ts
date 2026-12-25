/** Adapter from the authenticated Workflow Remote to one Sidebar Session. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-schedule/remote'
import type {
  WorkflowRemoteNodeEvidencePage, WorkflowRemoteNodeEvidenceRequest, WorkflowRemoteRunSummary,
} from '@deepseek-ai/dsh-schedule/workflow-types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import type {
  WorkflowArtifactId, WorkflowId, WorkflowNodeId, WorkflowNodeView, WorkflowObservedRun, WorkflowPanelController, WorkflowPanelProvider,
  WorkflowRemoteReply, WorkflowRunId, WorkflowRunSnapshotView, WorkflowRunSummary, WorkflowSampleId,
} from '../../workflow-types.ts'

type Remote = TypertRemoteNamespaceMap['gisWorkflowDag'] & {
  getRunSummary: (sessionId: SessionId, runId: string) => Promise<RemoteResult<WorkflowRemoteRunSummary>>
  listNodeEvidence: (sessionId: SessionId, runId: string, nodeId: string, page?: WorkflowRemoteNodeEvidenceRequest) =>
  Promise<RemoteResult<WorkflowRemoteNodeEvidencePage>>
}
type Result<T> = T extends Promise<RemoteResult<infer Value>> ? Value : never
type LiveSnapshot = Result<ReturnType<Remote['getRunSnapshot']>>
type LiveSummary = Result<ReturnType<Remote['listRuns']>>[number]

declare module '../../index.ts' {
  interface SidebarRightTabParamsMap {
    /** Selected run in the GIS Workflow canvas. */
    'workflow-canvas': { readonly workflowRunId: WorkflowRunId }
  }
}

function summary(run: LiveSummary): WorkflowRunSummary {
  const { runId, workflowId, name, revision, leaseGeneration, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
  const state = run.error?.code === 'GPU_QUARANTINED' ? 'quarantined' : run.state === 'ready' ? 'approved' : run.state
  return {
    runId: brandString<WorkflowRunId>(runId), workflowId: brandString<WorkflowId>(workflowId), name,
    revision, leaseGeneration, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, state,
    ...(run.approvedBy === null ? {} : { approvedBy: run.approvedBy }),
    ...(run.approvedAt === null ? {} : { approvedAt: new Date(run.approvedAt).toISOString() }),
  }
}

function reduceSummary(facts: LiveSnapshot['nodes'][number]['verifiedFacts']) {
  const result: NonNullable<WorkflowNodeView['reduction']> = {}
  for (const { name, value } of facts) {
    switch (name) {
      case 'completedCount': case 'skippedCount': case 'min': case 'mean': case 'median': case 'max':
        if (typeof value === 'number') result[name] = value
        break
      case 'sampled': case 'truncated': case 'chartTruncated':
        if (typeof value === 'boolean') result[name] = value
        break
    }
  }
  return result
}

function snapshot(value: LiveSnapshot & Pick<WorkflowRunSnapshotView, 'displayReason'>): WorkflowRunSnapshotView {
  const { run, nodes, samples, artifacts, ports, queued, displayReason } = value
  const authored = new Map(run.workflow.nodes.map(node => [node.nodeId, node]))
  const byNode = Map.groupBy(samples, sample => sample.nodeId)
  const views = nodes.map((node: LiveSnapshot['nodes'][number] & Pick<WorkflowNodeView, 'fanOutProgress'>) => {
    const kind = authored.get(node.nodeId)?.kind ?? ''
    const nodeSamples = byNode.get(node.nodeId) ?? []
    const facts = [...node.verifiedFacts, ...nodeSamples.flatMap(sample => sample.verifiedFacts)]
    const { state, attempt, dirty, verified, fanOutProgress } = node
    const diagnostic = node.diagnostic ?? (kind === 'reduce' && run.error?.nodeId === node.nodeId ? run.error.code : undefined)
    return {
      nodeId: brandString<WorkflowNodeId>(node.nodeId), kind, toolName: node.toolName ?? kind,
      state, attempt, dirty, verified,
      ...(diagnostic && { diagnostic }),
      ...(fanOutProgress && { fanOutProgress }),
      ...(kind === 'reduce' && verified && state === 'completed' && { reduction: reduceSummary(node.verifiedFacts) }),
      ...(facts.length === 0 ? {} : {
        verifiedFacts: { facts, sources: [...new Set(facts.flatMap(fact => fact.sources))] },
      }),
    }
  })
  return {
    ...summary(run), ...(displayReason && { displayReason }), workflow: run.workflow, ports, queued, nodes: views,
    samples: samples.map(({ sampleId, nodeId, state }) => ({
      sampleId: brandString<WorkflowSampleId>(sampleId), nodeId: brandString<WorkflowNodeId>(nodeId), state,
    })),
    artifacts: artifacts.map(({ artifactId, nodeId, sampleId, artifactPath, sha256, mimeType, publicationState, metadata }) => ({
      artifactId: brandString<WorkflowArtifactId>(artifactId), nodeId: brandString<WorkflowNodeId>(nodeId),
      ...(sampleId === null ? {} : { sampleId: brandString<WorkflowSampleId>(sampleId) }),
      artifactPath, sha256, publicationState, metadata, ...(mimeType === null ? {} : { mimeType }),
    })),
  }
}

async function invoke<T, V>(request: Promise<RemoteResult<T>>, project: (value: T) => V): Promise<WorkflowRemoteReply<V>> {
  const reply = await request
  if (reply.ok) return { ok: true, value: { ok: true, value: project(reply.value) } }
  const { error } = reply
  if (error.code === 'gis-workflow/refused') {
    const { code, ...diagnostic } = error.details
    return { ok: true, value: { ok: false, code, diagnostic } }
  }
  return { ok: false, error: { code: error.code } }
}

function fence(runId: WorkflowRunId, { revision, leaseGeneration }: WorkflowObservedRun) {
  return { runId, expectedRevision: revision, expectedLeaseGeneration: leaseGeneration }
}

/**
 * Scope workflow calls and navigation to one Session.
 * @param remote - Authenticated Remote namespace.
 * @param sessionId - Session owning the run and sidebar.
 * @param navigation - Session-local Sidebar actions.
 * @returns The Session-bound canvas and dashboard operations.
 */
export function createLiveWorkflowController(remote: Remote, sessionId: SessionId,
  navigation: Pick<WorkflowPanelController, 'onOpenArtifact' | 'onOpenCanvas'>): WorkflowPanelController {
  const ack = (): void => {}
  return {
    ...navigation,
    listRuns: () => invoke(remote.listRuns(sessionId), runs => runs.map(summary)),
    getRunSummary: runId => invoke(remote.getRunSummary(sessionId, runId), value => ({
      ...value, runId: brandString<WorkflowRunId>(value.runId), workflowId: brandString<WorkflowId>(value.workflowId),
      nodes: value.nodes.map(node => ({ ...node, nodeId: brandString<WorkflowNodeId>(node.nodeId) })),
    })),
    listNodeEvidence: (runId, nodeId, page) => invoke(remote.listNodeEvidence(sessionId, runId, nodeId, page), value => ({
      ...value, runId: brandString<WorkflowRunId>(value.runId), nodeId: brandString<WorkflowNodeId>(value.nodeId),
    })),
    getRunSnapshot: runId => invoke(remote.getRunSnapshot(sessionId, runId), snapshot),
    getHardwareStatus: () => invoke(remote.getHardwareStatus(sessionId), status => status),
    compareRuns: runIds => invoke(remote.compareRuns(sessionId, [...runIds]), report => report),
    exportRunComparison: runIds => invoke(remote.exportRunComparison(sessionId, [...runIds], 'csv'), csv => csv),
    approveRun: (runId, digests, observed) => invoke(remote.approveRun(sessionId, { ...fence(runId, observed), ...digests }), ack),
    runWorkflow: (runId, observed) => invoke(remote.startRun(sessionId, fence(runId, observed)), ack),
    pauseWorkflow: (runId, observed) => invoke(remote.controlRun(sessionId, { ...fence(runId, observed), action: 'pause' }), ack),
    resumeWorkflow: (runId, observed) => invoke(remote.controlRun(sessionId, { ...fence(runId, observed), action: 'resume' }), ack),
    cancelWorkflow: (runId, observed) => invoke(remote.controlRun(sessionId, { ...fence(runId, observed), action: 'cancel' }), ack),
    runSingleNode: (runId, nodeId, observed) => invoke(remote.runSingleNode(sessionId, { ...fence(runId, observed), nodeId }), ack),
    validateDraft: (run, workflow) => invoke(remote.validateDraft(sessionId, { ...fence(run.runId, run), workflow }), preview => preview),
    saveDraft: (run, workflow) =>
      invoke(remote.saveRevision(sessionId, { ...fence(run.runId, run), workflow }), saved => saved.expectedRevision),
  }
}

/**
 * Expose the workflow dashboard while the Remote service is available.
 * @param ctx - Sidebar client scope, after its navigation service is installed.
 */
export function registerLiveWorkflowProvider(ctx: Context): void {
  const interval: unknown = Object.getOwnPropertyDescriptor(globalThis, '__DSH_GIS_WORKFLOW_REFRESH_MS__')?.value
  if (typeof interval !== 'number') return
  const namespace = 'remote.gisWorkflowDag'
  ctx.inject([namespace], (ctx) => {
    const provider: WorkflowPanelProvider = {
      refreshIntervalMs: interval,
      // Cordis resolves dotted keys dynamically. The injection supplies this generated namespace.
      forSession: sessionId => createLiveWorkflowController(ctx.get(namespace) as Remote, sessionId, {
        onOpenCanvas: (runId) => { ctx.sidebarRight.openTabIn(sessionId, 'workflow-canvas', { params: { workflowRunId: runId } }) },
        onOpenArtifact: (artifact) => {
          if (artifact.publicationState !== 'reported' && artifact.publicationState !== 'published') return
          const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
          ctx.sidebarRight.openResourceIn(sessionId, fileAddressFor(sessionId, cwd, artifact.artifactPath))
        },
      }),
    }
    ctx.provide('sidebarRightWorkflow', provider)
  })
}
