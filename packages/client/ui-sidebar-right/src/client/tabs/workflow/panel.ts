/** Session-scoped Workflow reads and operator actions for the Workflow slot. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkflowComparison } from '@deepseek-ai/dsh-schedule/workflow-types'
import type {
  WorkflowApprovalDigests, WorkflowFailure, WorkflowHardwareStatusView, WorkflowNodeId, WorkflowPanelController,
  WorkflowRemoteReply, WorkflowReply, WorkflowRunId, WorkflowRunSnapshotView, WorkflowRunState, WorkflowRunSummary,
} from '../../workflow-types.ts'

/** Digests displayed and submitted together for approval. */
export const approvalKeys = ['graphDigest', 'paramsDigest', 'assetSnapshotDigest', 'budgetDigest'] as const

/**
 * Identify the compared revisions in baseline-first order.
 * @param runs - Inventory for the current Session.
 * @param selection - Run IDs in comparison order.
 * @returns Available IDs and a key that changes with either review counter.
 */
export function comparisonSelection(
  runs: readonly WorkflowRunSummary[],
  selection: readonly WorkflowRunId[],
): { runIds: WorkflowRunId[]; key: string } {
  const byId = new Map(runs.map(run => [run.runId, run]))
  const selected = selection.flatMap(id => byId.get(id) ?? [])
  return {
    runIds: selected.map(run => run.runId),
    key: JSON.stringify(selected.map(({ runId, revision, leaseGeneration }) => [runId, revision, leaseGeneration])),
  }
}

/** An explicit operator action; node actions carry the selected node identity. */
export type WorkflowCommand = { kind: 'approve' | 'run' | 'pause' | 'resume' | 'cancel' } |
  {
    kind: 'node'
    nodeId: WorkflowNodeId
  }

interface WorkflowPanelSnapshot {
  readonly runs?: readonly WorkflowRunSummary[] | undefined
  readonly run?: WorkflowRunSnapshotView | undefined
  readonly runId?: WorkflowRunId | undefined
  readonly hardware?: WorkflowHardwareStatusView | undefined
  readonly readFailure?: WorkflowFailure | undefined
  readonly actionFailure?: WorkflowFailure | undefined
  readonly busy: boolean
}

interface WorkflowPanel {
  hooks: { workflow: { subscribe: (listener: () => void) => () => void; getSnapshot: () => WorkflowPanelSnapshot } }
  refresh: () => void
  selectRun: (runId: WorkflowRunId) => void
  execute: (expected: WorkflowRunSnapshotView, command: WorkflowCommand) => Promise<void>
  openArtifact: WorkflowPanelController['onOpenArtifact']
  openCanvas: WorkflowPanelController['onOpenCanvas']
  compareRuns: ((runIds: readonly WorkflowRunId[]) => Promise<WorkflowReply<WorkflowComparison>>) | undefined
  exportRunComparison: ((runIds: readonly WorkflowRunId[]) => Promise<WorkflowReply<string>>) | undefined
  validateDraft: WorkflowPanelController['validateDraft']
  saveDraft: WorkflowPanelController['saveDraft']
}

const permissions: Readonly<Record<WorkflowCommand['kind'], readonly WorkflowRunState[]>> = {
  approve: ['awaiting_approval'],
  run: ['approved'],
  pause: ['running'],
  resume: ['paused'],
  cancel: ['draft', 'awaiting_approval', 'approved', 'running', 'paused'],
  node: ['approved', 'paused'],
}

/**
 * Check the local lifecycle gate before enabling or dispatching a command.
 * @param run - Latest run snapshot.
 * @param command - Requested operation.
 * @returns Whether the command can be submitted for Host authorization.
 */
export function canSubmit(run: WorkflowRunSnapshotView, command: WorkflowCommand): boolean {
  if (run.queued && command.kind !== 'cancel') return false
  if (!permissions[command.kind].includes(run.state)) return false
  if (command.kind === 'approve') return approvalKeys.every(key => run[key].length > 0)
  if (command.kind === 'node') return run.nodes.some(node => node.nodeId === command.nodeId && node.state !== 'running')
  return true
}

/**
 * Report a failed transport separately from an explicit Host refusal.
 * @param request - Session-bound RPC callback.
 * @returns The business outcome or transport failure.
 */
export async function invoke<T>(request: () => Promise<WorkflowRemoteReply<T>>): Promise<WorkflowReply<T>> {
  try {
    const reply = await request()
    return reply.ok ? reply.value : { ok: false, code: reply.error.code }
  } catch (_remoteFailure) {
    // The outcome may be unknown after a transport failure. Refresh before enabling commands again.
    return { ok: false, code: 'TRANSPORT' }
  }
}

function digestsOf(run: WorkflowRunSummary): WorkflowApprovalDigests {
  const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
  return { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest }
}

function send(remote: WorkflowPanelController, command: WorkflowCommand, run: WorkflowRunSnapshotView) {
  const observed = { revision: run.revision, leaseGeneration: run.leaseGeneration }
  switch (command.kind) {
    case 'approve': return remote.approveRun(run.runId, digestsOf(run), observed)
    case 'run': return remote.runWorkflow(run.runId, observed)
    case 'pause': return remote.pauseWorkflow(run.runId, observed)
    case 'resume': return remote.resumeWorkflow(run.runId, observed)
    case 'cancel': return remote.cancelWorkflow(run.runId, observed)
    case 'node': return remote.runSingleNode(run.runId, command.nodeId, observed)
  }
}

/**
 * Bind one Session's Workflow view. The renderer subscribes while the pane is mounted.
 * @param remote - Session-scoped Remote operations and navigation.
 * @param refreshIntervalMs - Delay between completed background reads.
 * @returns The slot's observable and plain callbacks.
 */
export function createWorkflowPanel(remote: WorkflowPanelController, refreshIntervalMs: number): WorkflowPanel {
  const store = createSnapshotStore<WorkflowPanelSnapshot>({ busy: true })
  const publish = (patch: Partial<WorkflowPanelSnapshot>): void => { store.set({ ...store.getSnapshot(), ...patch }) }
  let subscribers = 0
  let generation = 0
  let mutating = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function invalidate(): number {
    clearTimeout(timer)
    return ++generation
  }

  async function read(selected: WorkflowRunId | undefined, blocking: boolean): Promise<void> {
    if (mutating || subscribers === 0) return
    const current = invalidate()
    if (blocking) publish({ busy: true })
    const [inventory, hardware] = await Promise.all([
      invoke(() => remote.listRuns()), invoke(() => remote.getHardwareStatus()),
    ])
    if (current !== generation) return

    const prior = store.getSnapshot()
    const runs = inventory.ok ? inventory.value : prior.runs
    const runId = runs?.find(run => run.runId === selected)?.runId ?? runs?.[0]?.runId
    const snapshot = runId === undefined ? undefined : await invoke(() => remote.getRunSnapshot(runId))
    if (current !== generation) return

    const readFailure = [inventory, snapshot, hardware].find(result => result?.ok === false)
    const freshRun = snapshot?.ok ? snapshot.value : undefined
    publish({
      runs, runId,
      run: freshRun ?? (prior.run?.runId === runId ? prior.run : undefined),
      hardware: hardware.ok ? hardware.value : prior.hardware,
      readFailure: readFailure?.ok === false ? readFailure : undefined,
      busy: false,
    })
    if (current === generation) timer = setTimeout(() => { void read(runId, false) }, refreshIntervalMs)
  }

  const refresh = (): void => { void read(store.getSnapshot().runId, true) }

  function subscribe(listener: () => void): () => void {
    const unsubscribe = store.subscribe(listener)
    if (++subscribers === 1) refresh()
    return () => {
      unsubscribe()
      if (--subscribers === 0) {
        invalidate()
        publish({ busy: true })
      }
    }
  }

  function selectRun(runId: WorkflowRunId): void {
    if (store.getSnapshot().busy || !store.getSnapshot().runs?.some(run => run.runId === runId)) return
    publish({ runId, run: undefined, actionFailure: undefined, busy: true })
    void read(runId, true)
  }

  async function execute(expected: WorkflowRunSnapshotView, command: WorkflowCommand): Promise<void> {
    const { run, busy, readFailure } = store.getSnapshot()
    if (subscribers === 0 || busy || readFailure || !run) return
    if (run.runId !== expected.runId || run.state !== expected.state || run.revision !== expected.revision ||
      run.leaseGeneration !== expected.leaseGeneration || approvalKeys.some(key => run[key] !== expected[key])) {
      publish({ actionFailure: { ok: false, code: 'STALE_REVISION_OR_LEASE' } })
      return
    }
    if (!canSubmit(run, command)) return
    invalidate()
    mutating = true
    publish({ busy: true, actionFailure: undefined })
    const reply = await invoke(() => send(remote, command, expected))
    mutating = false
    if (!reply.ok) publish({ actionFailure: reply })
    refresh()
  }

  const validateDraft = remote.validateDraft?.bind(remote)
  const saveDraft = remote.saveDraft?.bind(remote)
  const openArtifact = remote.onOpenArtifact?.bind(remote)
  const openCanvas = remote.onOpenCanvas?.bind(remote)
  const compareRuns = remote.compareRuns?.bind(remote)
  const exportRunComparison = remote.exportRunComparison?.bind(remote)

  async function withSessionRuns<T>(
    runIds: readonly WorkflowRunId[],
    request: () => Promise<WorkflowRemoteReply<T>>,
  ): Promise<WorkflowReply<T>> {
    const selection = comparisonSelection(store.getSnapshot().runs ?? [], runIds)
    if (runIds.length < 2 || new Set(runIds).size !== runIds.length || selection.runIds.length !== runIds.length) {
      return { ok: false, code: 'RUN_NOT_FOUND' }
    }
    const reply = await invoke(request)
    if (!reply.ok || subscribers === 0) return reply
    // The Host reads fresh checkpoints for each request, including exports between inventory polls.
    const inventory = await invoke(() => remote.listRuns())
    if (!inventory.ok) return inventory
    if (comparisonSelection(inventory.value, runIds).key !== selection.key) {
      if (comparisonSelection(store.getSnapshot().runs ?? [], runIds).key === selection.key) refresh()
      return { ok: false, code: 'STALE_REVISION_OR_LEASE' }
    }
    return reply
  }

  return {
    hooks: { workflow: { subscribe, getSnapshot: () => store.getSnapshot() } },
    refresh, selectRun, execute, openArtifact, openCanvas, validateDraft, saveDraft,
    compareRuns: compareRuns && (runIds => withSessionRuns(runIds, () => compareRuns(runIds))),
    exportRunComparison: exportRunComparison && (runIds => withSessionRuns(runIds, () => exportRunComparison(runIds))),
  }
}
