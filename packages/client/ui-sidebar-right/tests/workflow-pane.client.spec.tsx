// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, assert, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkflowComparison } from '@deepseek-ai/dsh-schedule/workflow-types'
import { CsvDraftPreview } from '../src/client/tabs/workflow/CsvDraftPreview.tsx'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { WorkflowPane, type WorkflowPaneProps } from '../src/client/tabs/workflow/WorkflowPane.tsx'
import { createWorkflowPanel } from '../src/client/tabs/workflow/panel.ts'
import { registerLiveWorkflowProvider } from '../src/client/tabs/workflow/live.ts'
import { en, zh } from '../src/client/tabs/workflow/locales.ts'
import type {
  WorkflowActionErrorCode, WorkflowArtifactId, WorkflowArtifactView, WorkflowHardwareStatusView, WorkflowId,
  WorkflowNodeEvidencePageView, WorkflowNodeId, WorkflowPanelController, WorkflowRemoteReply, WorkflowRunId, WorkflowRunSnapshotView,
  WorkflowRunState,
} from '../src/client/workflow-types.ts'

const runId = 'run-1' as WorkflowRunId
const otherRunId = 'run-2' as WorkflowRunId
const thirdRunId = 'run-3' as WorkflowRunId
const observed = { revision: 7, leaseGeneration: 3 }
const nodeId = 'terrain' as WorkflowNodeId
const displayReason = { en: 'Read grid.tif · Write out/{tile}.tif', zh: '读取 grid.tif · 写入 out/{tile}.tif' }
const digests = {
  graphDigest: 'a'.repeat(64),
  paramsDigest: 'b'.repeat(64),
  assetSnapshotDigest: 'c'.repeat(64),
  budgetDigest: 'd'.repeat(64),
}
const artifact: WorkflowArtifactView = {
  artifactId: 'artifact-1' as WorkflowArtifactId, nodeId, artifactPath: 'workspace/elevation.tif',
  sha256: 'e'.repeat(64), mimeType: 'image/tiff', publicationState: 'staged', metadata: { bands: 1 },
}
const unavailable = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable' } as const
const hardware: WorkflowHardwareStatusView = {
  backends: {
    cuda: { detected: true, runnableInSandbox: true, isolationTier: 'exclusive_uuid' },
    rocm: { ...unavailable, detected: true }, mps: unavailable,
    cpu: { detected: true, runnableInSandbox: true, isolationTier: 'cpu_only' },
  },
  activeLeases: { count: 2, cpuThreads: 8, ramMiB: 4096 },
  quarantinedGpuUuids: ['GPU-abc123'],
}

function ok<T>(value: T): WorkflowRemoteReply<T> {
  return { ok: true, value: { ok: true, value } }
}

function snapshot(state: WorkflowRunState): WorkflowRunSnapshotView {
  return {
    ...digests, runId, workflowId: 'workflow-1' as WorkflowId, name: 'Terrain survey',
    revision: 7, leaseGeneration: 3, state, ...(state === 'awaiting_approval' && { displayReason }),
    samples: [], artifacts: [artifact],
    nodes: [
      { nodeId, label: 'Terrain tiles', toolName: 'terrain', kind: 'fan_out', state: 'completed', attempt: 2,
        dirty: true, invalidationReasons: ['Input tile changed'], fanOutProgress: {
          completed: 2, total: 5, succeeded: 1, reused: 1, skipped: 1, failed: 1, aborted: 1, running: 0, pending: 0,
        },
        verified: true, verifiedFacts: { facts: [{ name: 'bands', value: 1 }], sources: ['content', 'value'] } },
      { nodeId: 'merge' as WorkflowNodeId, label: 'Merge tiles', toolName: 'merge', kind: 'tool', state: 'pending',
        attempt: 0, dirty: false, verified: false },
    ],
  }
}

function mount(initialState: WorkflowRunState, secondRun = false, initial = snapshot(initialState), dictionary = en, {
  thirdRun = false, useAccess = allowAllAccess.useAccess, controller,
}: { thirdRun?: boolean; useAccess?: WorkflowPaneProps['useAccess']; controller?: WorkflowPanelController } = {}) {
  let current = initial
  const other = { ...snapshot('completed'), runId: otherRunId, name: 'Earlier survey', nodes: [], artifacts: [] }
  const third = { ...other, runId: thirdRunId, name: 'Latest survey' }
  const remote = {
    listRuns: vi.fn(async () => ok([current, ...(secondRun ? [other] : []), ...(thirdRun ? [third] : [])])),
    getRunSnapshot: vi.fn(async (id: WorkflowRunId) => ok(id === otherRunId ? other : id === thirdRunId ? third : current)),
    getRunSummary: vi.fn<WorkflowPanelController['getRunSummary']>(async (id) => {
      const run = id === otherRunId ? other : id === thirdRunId ? third : current
      const { revision, leaseGeneration } = run
      return ok({
        ...run, state: run.state === 'approved' ? 'ready' : run.state === 'draft' ? 'awaiting_approval'
          : run.state === 'quarantined' ? 'failed' : run.state,
        queued: run.queued ?? false, version: JSON.stringify(run),
        fence: { expectedRevision: revision, expectedLeaseGeneration: leaseGeneration }, nodes: [...run.nodes],
      })
    }),
    listNodeEvidence: vi.fn<WorkflowPanelController['listNodeEvidence']>(async (runId, nodeId) =>
      ok({ runId, nodeId, version: 'evidence-version', items: [], nextOffset: null })),
    getHardwareStatus: vi.fn(async () => ok(hardware)),
    compareRuns: vi.fn<NonNullable<WorkflowPanelController['compareRuns']>>(async runIds => ok({ runIds: [...runIds], rows: [] })),
    exportRunComparison: vi.fn<NonNullable<WorkflowPanelController['exportRunComparison']>>(async () => ok('')),
    approveRun: vi.fn<WorkflowPanelController['approveRun']>(async () => {
      current = { ...current, state: 'approved' }
      return ok(undefined)
    }),
    runWorkflow: vi.fn<WorkflowPanelController['runWorkflow']>(async () => {
      current = { ...current, state: 'running' }
      return ok(undefined)
    }),
    pauseWorkflow: vi.fn<WorkflowPanelController['pauseWorkflow']>(async () => {
      current = { ...current, state: 'paused' }
      return ok(undefined)
    }),
    resumeWorkflow: vi.fn<WorkflowPanelController['resumeWorkflow']>(async () => {
      current = { ...current, state: 'running' }
      return ok(undefined)
    }),
    cancelWorkflow: vi.fn<WorkflowPanelController['cancelWorkflow']>(async () => {
      current = { ...current, state: 'cancelled' }
      return ok(undefined)
    }),
    runSingleNode: vi.fn<WorkflowPanelController['runSingleNode']>(async () => ok(undefined)),
    onOpenArtifact: vi.fn<NonNullable<WorkflowPanelController['onOpenArtifact']>>(),
    onOpenCanvas: vi.fn<NonNullable<WorkflowPanelController['onOpenCanvas']>>(),
  } satisfies WorkflowPanelController
  const { hooks: { workflow }, ...callbacks } = createWorkflowPanel(controller ?? remote, 60_000)
  const unused = (): never => { throw new Error('Unexpected framework hook') }
  const bindCommands = vi.fn(() => () => {})
  const props: WorkflowPaneProps = {
    ...callbacks,
    ...allowAllAccess,
    useAccess,
    sessionId: 'session-1' as SessionId, useSession: unused, useProjection: unused, useConversation: unused,
    useInput: unused, useChat: unused, usePanelInfo: unused, useSessions: unused,
    useSessionStatus: unused, useSessionRetainInfo: unused,
    ...{ useTrajectory: unused, useResource: unused, useWorkspaces: unused },
    useContextMenu: contextMenuHook(),
    inputActions: { insertQuote: unused, captureInsertion: unused, insertText: unused, setDraft: unused,
      persistDraft: unused, addAttachments: unused, removeAttachment: unused, pruneAttachments: unused, submit: unused },
    useWorkflow: bindSnapshotSelector(workflow),
    useTabInfo: () => ({
      sidebar: { expanded: true, fullscreen: false }, panel: { id: 'pane' as PaneId, isFloating: false },
      tab: { id: 'tab' as TabId, kind: 'workflow', title: 'Workflow', contentId: 'sidebar://workflow', visible: true,
        navigation: { address: 'sidebar://workflow', params: undefined, revision: 0 },
        signal: new AbortController().signal,
        actions: { bindCommands, openResource: unused, openTab: unused, close: unused } },
    }),
    t: makeTranslate(dictionary),
  }
  const view = render(<WorkflowPane {...props} />)
  const button = (name: string) => view.getByRole('button', { name }) as HTMLButtonElement
  return { view, button, remote, workflow, callbacks, props, setRun: (run: WorkflowRunSnapshotView) => { current = run } }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([
  { dictionary: en, changed: 'Changed', recompute: 'Needs recompute', unverified: 'Unverified' },
  { dictionary: zh, changed: '已变更', recompute: '待重算', unverified: '未核验' },
])('shows the changed node state and recompute flag separately as $changed and $recompute', async ({
  dictionary, changed, recompute, unverified,
}) => {
  const run = snapshot('awaiting_approval')
  const [node] = run.nodes
  assert.isDefined(node, 'The workflow snapshot must include a node to mark as changed')
  const { view } = mount(run.state, false, {
    ...run, nodes: [{ ...node, state: 'dirty', verified: false }],
  }, dictionary)
  const nodes = within(await view.findByRole('region', { name: dictionary.nodes }))
  expect(nodes.getByText(changed)).toBeTruthy()
  expect(nodes.getByText(recompute)).toBeTruthy()
  expect(nodes.getByText(unverified)).toBeTruthy()
  expect(nodes.queryByText('dirty', { exact: true })).toBeNull()
  fireEvent.click(nodes.getByRole('button', { name: 'Terrain tiles' }))
  const inspector = within(await view.findByRole('region', { name: 'Terrain tiles' }))
  expect(inspector.getByText(changed)).toBeTruthy()
})

function comparison(runIds: readonly string[]): WorkflowComparison {
  const observation = (value: number | boolean) => ({ value, itemKey: 'tile', nodeId, receiptDigest: 'a', sourceField: 'value', readbackHash: 'b' })
  const row = { dataset: 'Terrain', split: 'Test', metric: 'Elevation', definition: 'Mean elevation', unit: 'm', formulaVersion: 'v1' }
  return { runIds: [...runIds], rows: [{ ...row, group: 1, incompatible: false,
    cells: runIds.map((id, index) => ({ runId: id, observations: [observation([10, 14, 10][index] ?? 10)],
      delta: index === 0 ? null : index === 1 ? 4 : 0 })),
  }, { ...row, group: 2, metric: 'Area', definition: 'Area in square metres', unit: 'm²', incompatible: true,
    cells: runIds.map((id, index) => ({ runId: id, observations: index === 0 ? [observation(100)] : [], delta: null })),
  }, { ...row, group: 3, metric: 'Area', definition: 'Area in hectares', unit: 'ha', formulaVersion: 'v2', incompatible: true,
    cells: runIds.map((id, index) => ({ runId: id, observations: index === 1 ? [observation(0.01)] : [], delta: null })),
  }] }
}

async function selectComparison(view: ReturnType<typeof mount>['view'], dictionary = en, third = false) {
  fireEvent.click(await view.findByText(dictionary.comparisonTitle))
  fireEvent.click(view.getByRole('checkbox', { name: 'Terrain survey' }))
  fireEvent.click(view.getByRole('checkbox', { name: 'Earlier survey' }))
  if (third) fireEvent.click(view.getByRole('checkbox', { name: 'Latest survey' }))
}

it('mounts the stock pane from its injected Remote and compares and exports in the current Session', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  vi.stubGlobal('__DSH_GIS_WORKFLOW_REFRESH_MS__', 60_000)
  const runs = [snapshot('completed'), { ...snapshot('completed'), runId: otherRunId, name: 'Earlier survey' }]
    .map(run => ({ ...run, approvedAt: null, approvedBy: null, error: null }))
  const sessionId = 'session-1' as SessionId
  const compareRuns = vi.fn(async (_session: SessionId, ids: string[]) => ({ ok: true, value: comparison(ids) }))
  const exportRunComparison = vi.fn(async () => ({ ok: true, value: 'metric,value\nElevation,14\n' }))
  ctx.provide('remote.gisWorkflowDag', {
    listRuns: async () => ({ ok: true, value: runs }),
    getRunSummary: async (_session: SessionId, id: string) => ({ ok: true, value: {
      ...runs.find(run => run.runId === id), version: 'summary-version', nodes: [],
    } }),
    getRunSnapshot: async (_session: SessionId, id: string) => ({ ok: true, value: {
      run: { ...runs.find(run => run.runId === id), workflow: { nodes: [] } }, nodes: [], samples: [], artifacts: [], ports: [],
    } }),
    getHardwareStatus: async () => ({ ok: true, value: hardware }),
    compareRuns, exportRunComparison,
  })
  registerLiveWorkflowProvider(ctx)
  await vi.waitFor(() => { expect(ctx.get('sidebarRightWorkflow')).toBeDefined() })
  const { view, button } = mount('completed', true, snapshot('completed'), en, {
    controller: ctx.sidebarRightWorkflow.forSession(sessionId),
  })
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:workflow'
    static override revokeObjectURL = () => {}
  })
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  await selectComparison(view)
  fireEvent.click(button(en.comparisonSubmit))
  expect(await view.findByText('Delta +4')).toBeDefined()
  fireEvent.click(button(en.comparisonDownload))
  await waitFor(() => { expect(download).toHaveBeenCalledOnce() })
  expect(compareRuns).toHaveBeenCalledExactlyOnceWith(sessionId, [runId, otherRunId])
  expect(exportRunComparison).toHaveBeenCalledExactlyOnceWith(sessionId, [runId, otherRunId], 'csv')
})

it('compares three selected runs and sends the switched baseline first on the next comparison', async () => {
  const { view, button, remote, callbacks } = mount('completed', true, snapshot('completed'), en, { thirdRun: true })
  remote.compareRuns.mockImplementation(async ids => ok(comparison(ids)))
  fireEvent.click(await view.findByText(en.comparisonTitle))
  expect(button(en.comparisonSubmit).disabled).toBe(true)
  fireEvent.click(view.getByRole('checkbox', { name: 'Terrain survey' }))
  expect(button(en.comparisonSubmit).disabled).toBe(true)
  fireEvent.click(view.getByRole('checkbox', { name: 'Earlier survey' }))
  fireEvent.click(view.getByRole('checkbox', { name: 'Latest survey' }))
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByRole('table', { name: en.comparisonResults })
  expect(remote.compareRuns).toHaveBeenLastCalledWith([runId, otherRunId, thirdRunId])
  const baseline = view.getByRole('combobox', { name: en.comparisonBaseline })
  fireEvent.change(baseline, { target: { value: thirdRunId } })
  expect(view.queryByRole('table')).toBeNull()
  expect(button(en.comparisonDownload).disabled).toBe(true)
  fireEvent.click(button(en.comparisonSubmit))
  const table = within(await view.findByRole('table', { name: en.comparisonResults }))
  expect(table.getByRole('columnheader', { name: 'Latest survey Baseline' })).toBeDefined()
  expect(remote.compareRuns).toHaveBeenLastCalledWith([thirdRunId, runId, otherRunId])
  fireEvent.click(view.getByRole('checkbox', { name: 'Latest survey' }))
  expect((baseline as HTMLSelectElement).value).toBe(runId)

  const foreign = 'different-session-run' as WorkflowRunId
  for (const runIds of [[runId, foreign], [runId, runId]]) {
    await expect(callbacks.compareRuns?.(runIds)).resolves.toEqual({ ok: false, code: 'RUN_NOT_FOUND' })
    await expect(callbacks.exportRunComparison?.(runIds)).resolves.toEqual({ ok: false, code: 'RUN_NOT_FOUND' })
  }
  expect(remote.compareRuns).toHaveBeenCalledTimes(2)
  expect(remote.exportRunComparison).not.toHaveBeenCalled()
})

it.each([
  { dictionary: en, difference: 'Same-name groups differ by unit · definition · formula version.', delta: 'Delta +4' },
  { dictionary: zh, difference: '同名指标存在差异 · 单位 · 定义 · 公式版本', delta: '差值 +4' },
])('renders verified deltas and incompatible group details in $dictionary.comparisonTitle', async ({ dictionary, difference, delta }) => {
  const { view, button, remote } = mount('completed', true, snapshot('completed'), dictionary)
  remote.compareRuns.mockImplementation(async ids => ok(comparison(ids)))
  await selectComparison(view, dictionary)
  fireEvent.click(button(dictionary.comparisonSubmit))
  const table = within(await view.findByRole('table', { name: dictionary.comparisonResults }))
  const [elevation, areaMetres, areaHectares] = table.getAllByRole('row').slice(1)
  if (!elevation || !areaMetres || !areaHectares) throw new Error('Expected three metric groups')
  expect(within(elevation).getByRole('cell', { name: '10' })).toBeDefined()
  expect(within(elevation).getByText('14')).toBeDefined()
  expect(within(elevation).getByText(delta)).toBeDefined()
  expect(within(elevation).getByText(dictionary.comparisonUnitValue.replace('{unit}', 'm'))).toBeDefined()
  expect(within(elevation).getByText(dictionary.comparisonDefinitionValue.replace('{definition}', 'Mean elevation'))).toBeDefined()
  for (const metric of [areaMetres, areaHectares]) {
    const row = within(metric)
    expect(row.getByText(dictionary.comparisonIncompatible)).toBeDefined()
    expect(row.getByText(dictionary.comparisonOtherGroup)).toBeDefined()
    expect(row.getByText(difference)).toBeDefined()
    expect(row.queryByText(delta)).toBeNull()
  }
})

it('requires a new comparison after a revision change and discards a late CSV', async () => {
  const initial = { ...snapshot('completed'), revision: 1 }
  const { view, button, remote, setRun } = mount('completed', true, initial)
  remote.compareRuns.mockImplementation(async ids => ok(comparison(ids)))
  const pending = Promise.withResolvers<WorkflowRemoteReply<string>>()
  remote.exportRunComparison.mockReturnValueOnce(pending.promise)
  const create = vi.fn(() => 'blob:stale')
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create })
  await selectComparison(view)
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByRole('table', { name: en.comparisonResults })
  expect(button(en.comparisonDownload).disabled).toBe(false)
  fireEvent.click(button(en.comparisonDownload))
  expect(remote.exportRunComparison).toHaveBeenCalledTimes(1)

  setRun({ ...initial, revision: 2 })
  fireEvent.click(button(en.refresh))
  await view.findByText('Rev #2')
  expect(view.queryByRole('table', { name: en.comparisonResults })).toBeNull()
  expect(view.getByText(en.comparisonStale)).toBeDefined()
  expect(button(en.comparisonDownload).disabled).toBe(true)
  await act(async () => { pending.resolve(ok('stale')) })
  expect(create).not.toHaveBeenCalled()
  expect(button(en.comparisonDownload).disabled).toBe(true)

  fireEvent.click(button(en.comparisonSubmit))
  await view.findByRole('table', { name: en.comparisonResults })
  expect(remote.compareRuns).toHaveBeenCalledTimes(2)
  expect(button(en.comparisonDownload).disabled).toBe(false)
  expect(view.queryByText(en.comparisonStale)).toBeNull()
})

it('rejects a CSV from a newer revision before the next inventory poll', async () => {
  const initial = { ...snapshot('completed'), revision: 1 }
  const { view, button, remote, setRun } = mount('completed', true, initial)
  remote.compareRuns.mockImplementation(async ids => ok(comparison(ids)))
  await selectComparison(view)
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByRole('table', { name: en.comparisonResults })
  const create = vi.fn(() => 'blob:stale')
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create })
  setRun({ ...initial, revision: 2 })
  fireEvent.click(button(en.comparisonDownload))
  await view.findByText('Rev #2')
  expect(create).not.toHaveBeenCalled()
  expect(view.queryByRole('table', { name: en.comparisonResults })).toBeNull()
  expect(button(en.comparisonDownload).disabled).toBe(true)
  expect(view.getByText(en.comparisonStale)).toBeDefined()
})

it('ignores an older comparison after a non-baseline run acquires a new lease', async () => {
  const initial = snapshot('completed')
  const { view, button, remote, setRun } = mount('completed', true, initial)
  const pending = Promise.withResolvers<WorkflowRemoteReply<WorkflowComparison>>()
  remote.compareRuns.mockReturnValueOnce(pending.promise)
  await selectComparison(view)
  fireEvent.change(view.getByRole('combobox', { name: en.comparisonBaseline }), { target: { value: otherRunId } })
  fireEvent.click(button(en.comparisonSubmit))
  expect(remote.compareRuns).toHaveBeenCalledWith([otherRunId, runId])
  setRun({ ...initial, leaseGeneration: initial.leaseGeneration + 1 })
  fireEvent.click(button(en.refresh))
  await view.findByText(en.comparisonStale)
  expect(button(en.comparisonDownload).disabled).toBe(true)
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByText(en.comparisonEmpty)
  await act(async () => { pending.resolve(ok(comparison([otherRunId, runId]))) })
  expect(view.queryByRole('table', { name: en.comparisonResults })).toBeNull()
  expect(view.getByText(en.comparisonEmpty)).toBeDefined()
  expect(button(en.comparisonDownload).disabled).toBe(false)
})

it('distinguishes empty verified metrics from groups without numeric deltas', async () => {
  const { view, button, remote } = mount('completed', true)
  await selectComparison(view)
  fireEvent.click(button(en.comparisonSubmit))
  expect(await view.findByText(en.comparisonEmpty)).toBeDefined()
  expect(view.queryByRole('table')).toBeNull()
  remote.compareRuns.mockImplementationOnce(async (ids) => {
    const result = comparison(ids)
    return ok({ ...result, rows: result.rows.filter(row => row.incompatible) })
  })
  fireEvent.click(button(en.comparisonSubmit))
  expect(await view.findByText(en.comparisonNoDeltas)).toBeDefined()
  expect(view.getByRole('table', { name: en.comparisonResults })).toBeDefined()
  expect(view.queryByText(en.comparisonEmpty)).toBeNull()
})

it('downloads the Host CSV verbatim, with a fixed filename and a released blob URL', async () => {
  const { view, button, remote } = mount('completed', true)
  const csv = 'metric,source\r\n\'=C2,[redacted]\r\n'
  remote.exportRunComparison.mockResolvedValue(ok(csv))
  const create = vi.fn<typeof URL.createObjectURL>(() => 'blob:comparison')
  const revoke = vi.fn()
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke })
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe('workflow-comparison.csv')
    expect(this.href).toBe('blob:comparison')
    expect(this.isConnected).toBe(true)
    expect(revoke).not.toHaveBeenCalled()
  })
  await selectComparison(view)
  fireEvent.change(view.getByRole('combobox', { name: en.comparisonBaseline }), { target: { value: otherRunId } })
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByText(en.comparisonEmpty)
  fireEvent.click(button(en.comparisonDownload))
  await waitFor(() => { expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:comparison') })
  expect(remote.exportRunComparison).toHaveBeenCalledExactlyOnceWith([otherRunId, runId])
  const blob = create.mock.calls[0]?.[0]
  if (!(blob instanceof Blob)) throw new Error('Expected a CSV blob')
  expect(blob.type).toBe('text/csv;charset=utf-8')
  expect(await blob.text()).toBe(csv)
  expect(clicked).toHaveBeenCalledTimes(1)
  expect(document.querySelector('a[download]')).toBeNull()
})

it('hides comparison and export controls from LiveShare viewers and handles a Host access refusal', async () => {
  const { view, button, props, remote } = mount('completed', true, snapshot('completed'), en, { useAccess: () => false })
  await view.findByRole('combobox', { name: en.selectRun })
  expect(view.queryByText(en.comparisonTitle)).toBeNull()
  expect(view.queryByRole('button', { name: en.comparisonDownload })).toBeNull()
  expect(remote.compareRuns).not.toHaveBeenCalled()
  expect(remote.exportRunComparison).not.toHaveBeenCalled()

  view.rerender(<WorkflowPane {...props} {...allowAllAccess} />)
  await selectComparison(view)
  const denied = { ok: false, error: { code: 'remote-access/denied' } } as const
  remote.compareRuns.mockResolvedValueOnce(denied)
  fireEvent.click(button(en.comparisonSubmit))
  expect((await view.findByText(en.comparisonDenied)).getAttribute('role')).toBe('alert')
  expect(button(en.comparisonDownload).disabled).toBe(true)
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByText(en.comparisonEmpty)
  remote.exportRunComparison.mockResolvedValueOnce(denied)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  fireEvent.click(button(en.comparisonDownload))
  expect((await view.findByText(en.comparisonDenied)).getAttribute('role')).toBe('alert')
  expect(click).not.toHaveBeenCalled()
})

it('clears the comparison and discards a pending download when the sidebar switches Sessions', async () => {
  const { view, button, remote, props } = mount('completed', true)
  const pending = Promise.withResolvers<WorkflowRemoteReply<string>>()
  remote.exportRunComparison.mockReturnValueOnce(pending.promise)
  await selectComparison(view)
  fireEvent.click(button(en.comparisonSubmit))
  await view.findByText(en.comparisonEmpty)
  fireEvent.click(button(en.comparisonDownload))
  expect(remote.exportRunComparison).toHaveBeenCalledTimes(1)

  const nextRun = { ...snapshot('completed'), name: 'New session survey' }
  const nextRuns = [nextRun, { ...nextRun, runId: otherRunId, name: 'New session baseline' }]
  const { hooks: { workflow }, ...next } = createWorkflowPanel({ ...remote,
    listRuns: async () => ok(nextRuns), getRunSnapshot: async () => ok(nextRun),
  }, 60_000)
  view.rerender(<WorkflowPane {...props} {...next} useWorkflow={bindSnapshotSelector(workflow)} sessionId={'session-2' as SessionId} />)
  fireEvent.click(await view.findByText(en.comparisonTitle))
  expect(view.queryByText(en.comparisonEmpty)).toBeNull()
  const checkbox = view.getByRole('checkbox', { name: nextRun.name }) as HTMLInputElement
  expect(checkbox.checked).toBe(false)
  expect(button(en.comparisonDownload).disabled).toBe(true)

  const create = vi.fn(() => 'blob:stale')
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create })
  await act(async () => { pending.resolve(ok('stale')) })
  expect(create).not.toHaveBeenCalled()
})

it('shows run status, hardware and quarantine, and copies and approves the four displayed digests', async () => {
  const copy = vi.spyOn(primitives, 'writeClipboard').mockResolvedValue(true)
  const { view, button, remote } = mount('awaiting_approval', true)
  expect(await view.findByText('Awaiting approval')).toBeDefined()
  expect(view.getByText('Rev #7')).toBeDefined()
  expect(view.getByText('Lease gen #3')).toBeDefined()
  expect(view.getByRole('combobox', { name: 'Select run' })).toBeDefined()
  const telemetry = within(view.getByRole('region', { name: 'Hardware and resources' }))
  expect(telemetry.getByText('2 active leases · CPU 8 threads · RAM 4096 MiB')).toBeDefined()
  expect(telemetry.getByText(/Sandbox runnable · Exclusive device/)).toBeDefined()
  expect(telemetry.getByRole('alert').textContent).toContain('GPU-abc123')
  const approval = within(view.getByRole('region', { name: 'Digests awaiting approval' }))
  expect(approval.getByText(displayReason.en)).toBeDefined()
  expect(approval.getByText('Rev #7')).toBeDefined()
  expect(approval.getByText('Lease gen #3')).toBeDefined()
  expect(approval.getAllByTitle(/^[a-d]{64}$/u)).toHaveLength(4)
  expect(approval.getByTitle(digests.graphDigest).textContent).toBe('aaaaaaaaaaaa…aaaa')
  expect(button('Run').disabled).toBe(true)
  expect(button('Run node Terrain tiles').disabled).toBe(true)
  expect(remote.approveRun).not.toHaveBeenCalled()
  expect(remote.runWorkflow).not.toHaveBeenCalled()
  fireEvent.click(button('Copy Graph digest'))
  expect(await view.findByText('Digest copied')).toBeDefined()
  expect(copy).toHaveBeenCalledExactlyOnceWith(digests.graphDigest)
  fireEvent.click(button('Approve'))
  expect(await view.findByText('Approved')).toBeDefined()
  expect(remote.approveRun).toHaveBeenCalledExactlyOnceWith(runId, digests, observed)
  expect(remote.runWorkflow).not.toHaveBeenCalled()
  fireEvent.change(view.getByRole('combobox', { name: 'Select run' }), { target: { value: otherRunId } })
  await waitFor(() => { expect(remote.getRunSnapshot).toHaveBeenLastCalledWith(otherRunId) })
  await waitFor(() => { expect(view.queryByRole('region', { name: 'Nodes' })).toBeNull() })
})

it('dispatches the manual run, pause, resume, cancel, node and refresh controls', async () => {
  const { view, button, remote } = mount('approved')
  await view.findByText('Approved')
  fireEvent.click(button('Run node Terrain tiles'))
  await waitFor(() => { expect(button('Run').disabled).toBe(false) })
  expect(remote.runSingleNode).toHaveBeenCalledExactlyOnceWith(runId, nodeId, observed)
  fireEvent.click(button('Run'))
  await view.findByText('Running')
  expect(remote.runWorkflow).toHaveBeenCalledExactlyOnceWith(runId, observed)
  expect(button('Run node Terrain tiles').disabled).toBe(true)
  fireEvent.click(button('Pause'))
  await view.findByText('Paused')
  expect(remote.pauseWorkflow).toHaveBeenCalledExactlyOnceWith(runId, observed)
  fireEvent.click(button('Resume'))
  await view.findByText('Running')
  expect(remote.resumeWorkflow).toHaveBeenCalledExactlyOnceWith(runId, observed)
  fireEvent.click(button('Cancel'))
  await view.findByText('Cancelled')
  expect(remote.cancelWorkflow).toHaveBeenCalledExactlyOnceWith(runId, observed)
  expect(button('Cancel').disabled).toBe(true)
  const reads = remote.listRuns.mock.calls.length
  fireEvent.click(button('Refresh'))
  await waitFor(() => { expect(button('Refresh').disabled).toBe(false) })
  expect(remote.listRuns).toHaveBeenCalledTimes(reads + 1)
})

it.each<WorkflowActionErrorCode>([
  'STALE_REVISION_OR_LEASE', 'APPROVAL_DIGEST_MISMATCH', 'SESSION_BUSY', 'POLICY_DENIED', 'GPU_QUARANTINED',
])('shows the Remote refusal %s and keeps the last run visible', async (code) => {
  const { view, button, remote } = mount('approved')
  await view.findByText('Approved')
  remote.runWorkflow.mockResolvedValueOnce({ ok: true, value: { ok: false, code } })
  fireEvent.click(button('Run'))
  const failure = await view.findByText(code)
  expect(failure.closest('[role=alert]')).not.toBeNull()
  expect(view.getByText('Rev #7')).toBeDefined()
})

it('shows ordered nodes and their evidence, and jumps to the exact selected artifact', async () => {
  const { view, button, remote } = mount('approved')
  const region = within(await view.findByRole('region', { name: 'Nodes' }))
  expect(region.getAllByRole('listitem').map(item => item.textContent)).toEqual([
    expect.stringContaining('Terrain tiles'), expect.stringContaining('Merge tiles'),
  ])
  expect(region.getByText('Input tile changed')).toBeDefined()
  expect(region.getByText('2 / 5 samples')).toBeDefined()
  expect(region.getByText('Succeeded 1 · Reused 1 · Skipped 1 · Failed 1 · Aborted 1')).toBeDefined()
  expect(region.getByText('Verified')).toBeDefined()
  expect(region.getByText('Unverified')).toBeDefined()
  fireEvent.click(button('Terrain tiles'))
  const inspector = within(view.getByRole('region', { name: 'Terrain tiles' }))
  expect(await inspector.findByText('Verified facts')).toBeDefined()
  expect(inspector.getByText('content')).toBeDefined()
  expect(inspector.getByText('value')).toBeDefined()
  expect(inspector.getByText('bands').closest('div')?.textContent).toBe('bands1')
  expect(inspector.queryByText(/"name": "bands"/u)).toBeNull()
  expect(inspector.getByText('Staged')).toBeDefined()
  expect(inspector.getByTitle(artifact.sha256).textContent).toBe('SHA-256 eeeeeeeeeeee…eeee')
  fireEvent.click(inspector.getByRole('button', { name: 'Jump to artifact' }))
  expect(remote.onOpenArtifact).toHaveBeenCalledExactlyOnceWith(artifact)
  fireEvent.click(button('Open canvas'))
  expect(remote.onOpenCanvas).toHaveBeenCalledExactlyOnceWith(runId)
})

it.each([
  ['English', en, '120 ms', '0 bytes'],
  ['Chinese', zh, '120 毫秒', '0 字节'],
] as const)('summarizes a node receipt in %s and reveals JSON on request', async (_locale, dictionary, duration, size) => {
  const label = 'Terrain tiles'
  const run = snapshot('approved')
  const { view, button, remote } = mount('approved', false, {
    ...run, nodes: run.nodes.map(node => ({ ...node, diagnostic: 'SAMPLE_FAILED' })),
  }, dictionary)
  const started = '2026-12-26T12:00:00.000Z'
  const finished = '2026-12-26T12:00:00.120Z'
  remote.listNodeEvidence.mockResolvedValueOnce(ok({
    runId, nodeId, version: 'evidence-version', nextOffset: null,
    items: [{
      status: 'current', itemKey: '', executionSeq: 5, revision: 7, receiptDigest: 'f'.repeat(64),
      outputsDigest: digests.graphDigest, verifiedFactsDigest: digests.paramsDigest, outputPorts: ['tiles'],
      outputArtifacts: [{ path: 'workspace/receipt.tif', sha256: artifact.sha256, sizeBytes: 0, publicationState: 'published' }],
      verifiedFacts: [
        { name: 'durationMs', value: 120, unit: 'ms' },
        { name: 'startedAt', value: Date.parse(started), unit: 'ms' },
        { name: 'finishedAt', value: Date.parse(finished), unit: 'ms' },
      ].map(fact => ({ ...fact, definition: fact.name, formulaVersion: 'v1', sourceField: fact.name,
        readbackHash: digests.budgetDigest, sources: ['value' as const] })),
    }],
  }))
  await view.findByRole('region', { name: dictionary.nodes })
  fireEvent.click(button(label))
  const inspector = within(view.getByRole('region', { name: label }))
  expect(inspector.getByText(dictionary.evidenceStatus).closest('div')?.textContent).toContain(dictionary.completed)
  expect(inspector.getByText(dictionary.evidenceDiagnostic).closest('div')?.textContent).toContain('SAMPLE_FAILED')
  const summary = await inspector.findByText(`${dictionary.receiptCurrent} · #5 · ${dictionary.revision.replace('{revision}', '7')}`)
  fireEvent.click(summary)
  const receipt = summary.closest('details')!
  const detail = within(receipt)
  expect(detail.getByText(dictionary.evidenceDuration).closest('div')?.textContent).toContain(duration)
  expect(detail.getByText(started).getAttribute('datetime')).toBe(started)
  expect(detail.getByText(finished).getAttribute('datetime')).toBe(finished)
  expect(detail.getByText('workspace/receipt.tif')).toBeDefined()
  expect(detail.getByText(dictionary.published)).toBeDefined()
  expect(detail.getByText(size)).toBeDefined()
  expect(detail.getByText(digests.graphDigest)).toBeDefined()
  expect(detail.getByText(digests.paramsDigest)).toBeDefined()
  expect(receipt.querySelectorAll('code[title]')).toHaveLength(1)
  expect(receipt.querySelector('pre')).toBeNull()
  const raw = detail.getByText(dictionary.evidenceRawJson)
  expect(raw.closest('details')?.open).toBe(false)
  fireEvent.click(raw)
  expect(await detail.findByText(/"name": "durationMs"/u)).toBeDefined()
  fireEvent.click(raw)
  await waitFor(() => { expect(receipt.querySelector('pre')).toBeNull() })
})

it('removes superseded approval during a poll and shows only the successor review when it arrives', async () => {
  vi.useFakeTimers()
  const prior = snapshot('awaiting_approval')
  const { view, button, callbacks, remote, setRun } = mount('awaiting_approval')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(within(view.getByRole('region', { name: en.approval })).getByText('Rev #7')).toBeDefined()

  const nextDigests = { ...digests, paramsDigest: 'f'.repeat(64) }
  const next = { ...prior, ...nextDigests, revision: 8, leaseGeneration: 4, approvedBy: 'Earlier reviewer',
    displayReason: { en: 'Read revised grid.tif', zh: '读取更新后的 grid.tif' } }
  const pending = Promise.withResolvers<WorkflowRemoteReply<WorkflowRunSnapshotView>>()
  remote.getRunSnapshot.mockReturnValueOnce(pending.promise)
  setRun(next)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(remote.getRunSnapshot).toHaveBeenCalledTimes(2)
  expect(view.queryByRole('region', { name: en.approval })).toBeNull()
  expect(view.queryByRole('button', { name: en.approve })).toBeNull()
  await act(async () => { await callbacks.execute(prior, { kind: 'approve' }) })
  expect(remote.approveRun).not.toHaveBeenCalled()

  await act(async () => { pending.resolve(ok(next)) })
  const approval = within(view.getByRole('region', { name: en.approval }))
  expect(approval.getByText('Rev #8')).toBeDefined()
  expect(approval.getByText('Lease gen #4')).toBeDefined()
  expect(approval.getByText(next.displayReason.en)).toBeDefined()
  expect(view.queryByText('Rev #7')).toBeNull()
  expect(view.queryByText(displayReason.en)).toBeNull()
  expect(view.queryByText(/Earlier reviewer/u)).toBeNull()
  expect(view.queryByTitle(digests.paramsDigest)).toBeNull()
  for (const digest of Object.values(nextDigests)) expect(approval.getByTitle(digest)).toBeDefined()
  await act(async () => { fireEvent.click(button(en.approve)) })
  expect(remote.approveRun).toHaveBeenCalledExactlyOnceWith(runId, nextDigests, { revision: 8, leaseGeneration: 4 })
  expect(view.queryByRole('region', { name: en.approval })).toBeNull()
})

it('refuses approval when an updated snapshot supersedes the displayed digests', async () => {
  const { view, button, callbacks, remote, workflow, setRun } = mount('awaiting_approval')
  await view.findByText('Awaiting approval')
  const oldRun = workflow.getSnapshot().run
  if (!oldRun) throw new Error('Expected the original run snapshot')
  setRun({ ...oldRun, graphDigest: 'f'.repeat(64) })
  fireEvent.click(button('Refresh'))
  await view.findByTitle('f'.repeat(64))
  await act(async () => { await callbacks.execute(oldRun, { kind: 'approve' }) })
  expect(remote.approveRun).not.toHaveBeenCalled()
  expect(view.getByText('STALE_REVISION_OR_LEASE')).toBeDefined()
})

it('refreshes the live run and hardware while mounted and releases the polling timer on unmount', async () => {
  vi.useFakeTimers()
  const { view, remote, setRun } = mount('running')
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(view.getByText('Running')).toBeDefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(remote.getRunSummary).toHaveBeenCalledTimes(2)
  expect(remote.getRunSnapshot).toHaveBeenCalledTimes(1)
  expect(remote.listNodeEvidence).not.toHaveBeenCalled()
  const initialSummary = await remote.getRunSummary(runId)
  if (!initialSummary.ok || !initialSummary.value.ok) throw new Error('Missing workflow summary')
  remote.getRunSummary.mockResolvedValueOnce(ok({ ...initialSummary.value.value, version: 'receipt-changed' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(remote.getRunSnapshot).toHaveBeenCalledTimes(2)
  setRun(snapshot('completed'))
  remote.getHardwareStatus.mockResolvedValueOnce(ok({ ...hardware, quarantinedGpuUuids: [] }))
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(view.getAllByText('Completed')).toHaveLength(2)
  expect(view.queryByText('GPU-abc123')).toBeNull()
  view.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(remote.listRuns).toHaveBeenCalledTimes(4)
})

it('reads only the selected node and restarts paging when the receipt version changes', async () => {
  const { view, button, remote } = mount('running')
  const page = (version: string, nextOffset: number | null, items: WorkflowNodeEvidencePageView['items']) =>
    ok({ version, nextOffset, items, runId, nodeId })
  const entry = { revision: 7, itemKey: 'sample-a', receiptDigest: 'e'.repeat(64), outputArtifacts: [] }
  const current: WorkflowNodeEvidencePageView['items'][number] = {
    ...entry, status: 'current', executionSeq: 3, outputPorts: [], outputsDigest: null, verifiedFactsDigest: null, verifiedFacts: [],
  }
  remote.listNodeEvidence
    .mockResolvedValueOnce(page('current', null, [current]))
    .mockResolvedValueOnce(page('history-1', 1, [{ ...entry, executionSeq: 1, status: 'historical' }]))
    .mockResolvedValueOnce(page('history-2', null, [{ ...entry, executionSeq: 99, status: 'historical' }]))
    .mockResolvedValueOnce(page('history-2', null, [
      { ...entry, executionSeq: 2, status: 'incomplete' },
      { executionSeq: 4, status: 'verification_failed' },
    ]))
  await view.findByRole('region', { name: en.nodes })
  expect(remote.listNodeEvidence).not.toHaveBeenCalled()
  fireEvent.click(button('Terrain tiles'))
  await view.findByText(/^Current receipt · #3/u)
  expect(remote.listNodeEvidence).toHaveBeenLastCalledWith(runId, nodeId, { scope: 'current', offset: 0 })
  fireEvent.click(button(en.receiptHistoryScope))
  await view.findByText(/^Historical receipt · #1/u)
  fireEvent.click(button(en.receiptLoadMore))
  await view.findByText(/^Incomplete receipt · #2/u)
  expect(view.getByText(/^Receipt verification failed · #4/u)).toBeDefined()
  expect(view.queryByText(/^Historical receipt/u)).toBeNull()
  expect(remote.listNodeEvidence.mock.calls.slice(-2)).toEqual([
    [runId, nodeId, { scope: 'history', offset: 1 }],
    [runId, nodeId, { scope: 'history', offset: 0 }],
  ])
})

it.each([[1, 1], [50, 12], [51, 8], [0, 8], [2.5, 8]] as const)(
  'previews %s regular rows within bounds and retains later CSV and manifest issues', (previewRows, visible) => {
    const rows = Array.from({ length: 12 }, (_, index) => `regular-${index + 1},value`)
    const nodes = [{
      nodeId: 'input', kind: 'input' as const, params: { batch: { sources: {
        csv: { csv: ['name,value', ...rows, 'extra,cell,kept', 'broken,"bad"quote', 'formula,=1+2', 'flagged,valid'].join('\n') },
        manifest: { columns: { name: 'string' }, rows: [...rows.map(name => ({ name })), { name: ['invalid record'] }] },
      } } },
    }]
    const failure = { ok: false as const, code: 'INVALID_BATCH_FIELD', diagnostic: {
      location: { nodeId: 'input', file: 'csv', row: 17 },
    } }
    const view = render(<CsvDraftPreview nodes={nodes} failure={failure} checked={false} t={makeTranslate(en)} previewRows={previewRows} />)
    const csv = within(view.getByRole('table', { name: 'Node input · Source csv' }))
    expect(csv.getAllByRole('cell', { name: /^regular-\d+$/u })).toHaveLength(visible)
    expect(csv.getByText(/"extra","cell","kept"/u)).toBeDefined()
    expect(csv.getByText('broken,"bad"quote')).toBeDefined()
    expect(csv.getByText('=1+2')).toBeDefined()
    const flagged = csv.getByText('flagged').closest('tr')
    expect(flagged?.dataset.hostIssue).toBe('true')
    expect(view.getByText(/invalid record/u)).toBeDefined()
  },
)

it('keeps the Chinese Host summary with all four identities and both counters when approving', async () => {
  const { view, button, remote } = mount('awaiting_approval', false, snapshot('awaiting_approval'), zh)
  const approval = within(await view.findByRole('region', { name: zh.approval }))
  expect(approval.getByText(displayReason.zh)).toBeDefined()
  for (const digest of Object.values(digests)) expect(approval.getByTitle(digest)).toBeDefined()
  expect(approval.getByText('修订 #7')).toBeDefined()
  expect(approval.getByText('租约代次 #3')).toBeDefined()
  fireEvent.click(button('批准'))
  await view.findByText('已批准')
  expect(remote.approveRun).toHaveBeenCalledExactlyOnceWith(runId, digests, observed)
})

it('shows active sample counts and distinguishes waiting, running and verified aggregation results', async () => {
  const run = snapshot('running')
  const base = { kind: 'reduce', toolName: 'reduce', attempt: 1, dirty: false, verified: false }
  const { view } = mount('running', false, { ...run, nodes: [
    { ...base, nodeId, kind: 'fan_out', state: 'running', fanOutProgress: {
      total: 5, completed: 2, succeeded: 1, reused: 1, skipped: 0, failed: 0, aborted: 0, pending: 2, running: 1,
    } },
    { ...base, nodeId: 'waiting' as WorkflowNodeId, state: 'pending' },
    { ...base, nodeId: 'active' as WorkflowNodeId, state: 'running' },
    { ...base, nodeId: 'summary' as WorkflowNodeId, state: 'completed', verified: true, reduction: {
      completedCount: 4, skippedCount: 1, min: 0, mean: 3, median: 2, max: 8, chartTruncated: false,
    } },
  ] })
  expect(await view.findByText(/Running 1 · Pending 2/u)).toBeDefined()
  for (const text of [en.reduceWaiting, en.aggregating, 'Aggregation complete · Included 4 · Skipped 1',
    'Minimum 0', 'Mean 3', 'Median 2', 'Maximum 8', en.chartReady]) expect(view.getByText(text)).toBeDefined()
})

it('distinguishes disabled reductions, allowed empty output, and refusals without inventing chart data', async () => {
  const base = { kind: 'reduce', toolName: 'reduce', attempt: 1, dirty: false, verified: false }
  const { view } = mount('failed', false, { ...snapshot('failed'), nodes: [
    { ...base, nodeId, state: 'skipped' },
    { ...base, nodeId: 'empty' as WorkflowNodeId, state: 'completed', verified: true,
      reduction: { completedCount: 0, skippedCount: 3 } },
    { ...base, nodeId: 'refused' as WorkflowNodeId, state: 'failed', diagnostic: 'UNAPPROVED_REDUCE_SKIP' },
  ] })
  expect(await view.findByText(en.reduceDisabled)).toBeDefined()
  expect(view.getByText('All 3 samples skipped by policy. No statistics or chart data')).toBeDefined()
  expect(view.getByText(en.UNAPPROVED_REDUCE_SKIP)).toBeDefined()
  expect(view.queryByText(en.chartReady)).toBeNull()
})

it('shows the Host impact beside the unchanged approval identities without treating a budget as elapsed time', async () => {
  const run = snapshot('awaiting_approval')
  const reason = 'Approve survey?\nRead grid.tif · Write out.tif\nBudget limits 120 s\nOverwrite requested.'
  const { view, remote, button } = mount(run.state, false, { ...run, displayReason: { ...displayReason, en: reason } })
  const approval = within(await view.findByRole('region', { name: en.approval }))
  expect(approval.getByText('Approve survey?')).toBeDefined()
  expect(approval.getByText(/Read grid.tif · Write out.tif/u).textContent).toBe(reason.slice(reason.indexOf('\n') + 1))
  expect(approval.getAllByTitle(/^[a-f0-9]{64}$/u)).toHaveLength(4)
  expect(view.queryByText(/Duration/u)).toBeNull()
  fireEvent.click(button(en.approve))
  expect(remote.approveRun).toHaveBeenCalledExactlyOnceWith(runId, digests, observed)
})

it('shows the running batch, verified node duration and named blocker without a percentage estimate', async () => {
  const run = snapshot('running')
  const [batch, tool] = run.nodes
  assert.isDefined(batch)
  assert.isDefined(tool)
  const { view } = mount(run.state, false, { ...run, nodes: [
    { ...batch, state: 'running', dirty: false },
    { ...tool, state: 'completed', verified: true, verifiedFacts: {
      facts: [{ name: 'durationMs', value: 1250, unit: 'ms' }], sources: ['value'],
    } },
    { ...tool, nodeId: 'export' as WorkflowNodeId, label: 'Export', state: 'blocked', diagnostic: 'POLICY_DENIED' },
  ] })
  expect(await view.findByText('Nodes · Completed 1 / 3')).toBeDefined()
  expect(view.getByText('Running · Terrain tiles · 2 / 5 samples')).toBeDefined()
  expect(view.getByText('Duration · 1250 ms')).toBeDefined()
  expect(view.getByText('Blocked · Export').parentElement?.textContent).toContain('POLICY_DENIED')
  expect(view.queryByRole('progressbar')).toBeNull()
})

it('omits ambiguous, stale, unverified and sample-level durations', async () => {
  const run = snapshot('failed')
  const [node] = run.nodes
  assert.isDefined(node)
  const fact = { name: 'durationMs', value: 123 }
  const base = { ...node, dirty: false, kind: 'tool', verifiedFacts: { facts: [fact], sources: ['value'] as const } }
  const { view } = mount(run.state, false, { ...run, nodes: [
    { ...base, dirty: true }, { ...base, verified: false }, { ...base, kind: 'fan_out' },
    { ...base, verifiedFacts: { facts: [fact, fact], sources: ['value'] as const } },
    { ...base, verifiedFacts: { facts: [{ ...fact, unit: 's' }], sources: ['value'] as const } },
    { ...base, verifiedFacts: { facts: { durationMs: -1 }, sources: ['value'] as const } },
  ].map((entry, index) => ({ ...entry, nodeId: String(index) as WorkflowNodeId })) })
  await view.findByRole('region', { name: en.nodes })
  expect(view.queryByText(/Duration/u)).toBeNull()
})
