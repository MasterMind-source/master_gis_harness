// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { WorkflowPane, type WorkflowPaneProps } from '../src/client/tabs/workflow/WorkflowPane.tsx'
import { createWorkflowPanel } from '../src/client/tabs/workflow/panel.ts'
import { en } from '../src/client/tabs/workflow/locales.ts'
import type {
  WorkflowActionErrorCode, WorkflowArtifactId, WorkflowArtifactView, WorkflowHardwareStatusView, WorkflowId,
  WorkflowNodeId, WorkflowPanelController, WorkflowRemoteReply, WorkflowRunId, WorkflowRunSnapshotView, WorkflowRunState,
} from '../src/client/workflow-types.ts'

const runId = 'run-1' as WorkflowRunId
const otherRunId = 'run-2' as WorkflowRunId
const observed = { revision: 7, leaseGeneration: 3 }
const nodeId = 'terrain' as WorkflowNodeId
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
    revision: 7, leaseGeneration: 3, state,
    samples: [], artifacts: [artifact],
    nodes: [
      { nodeId, label: 'Terrain tiles', toolName: 'terrain', kind: 'fan_out', state: 'completed', attempt: 2,
        dirty: true, invalidationReasons: ['Input tile changed'], fanOutProgress: { completed: 2, total: 5 },
        verified: true, verifiedFacts: { facts: [{ name: 'bands', value: 1 }], sources: ['content', 'value'], artifacts: [], receipts: [] } },
      { nodeId: 'merge' as WorkflowNodeId, label: 'Merge tiles', toolName: 'merge', kind: 'tool', state: 'pending',
        attempt: 0, dirty: false, verified: false },
    ],
  }
}

function mount(initialState: WorkflowRunState, secondRun = false) {
  let current = snapshot(initialState)
  const other = { ...snapshot('completed'), runId: otherRunId, name: 'Earlier survey', nodes: [], artifacts: [] }
  const remote = {
    listRuns: vi.fn(async () => ok(secondRun ? [current, other] : [current])),
    getRunSnapshot: vi.fn(async (id: WorkflowRunId) => ok(id === otherRunId ? other : current)),
    getHardwareStatus: vi.fn(async () => ok(hardware)),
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
  const { hooks: { workflow }, ...callbacks } = createWorkflowPanel(remote, 60_000)
  const unused = (): never => { throw new Error('Unexpected framework hook') }
  const bindCommands = vi.fn(() => () => {})
  const props: WorkflowPaneProps = {
    ...callbacks,
    ...allowAllAccess,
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
    t: makeTranslate(en),
  }
  const view = render(<WorkflowPane {...props} />)
  const button = (name: string) => view.getByRole('button', { name }) as HTMLButtonElement
  return { view, button, remote, workflow, callbacks, setRun: (run: WorkflowRunSnapshotView) => { current = run } }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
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
  expect(region.getByText('Verified')).toBeDefined()
  expect(region.getByText('Unverified')).toBeDefined()
  fireEvent.click(button('Terrain tiles'))
  const inspector = within(view.getByRole('region', { name: 'Terrain tiles' }))
  expect(inspector.getByText('Verified facts')).toBeDefined()
  expect(inspector.getByText('content')).toBeDefined()
  expect(inspector.getByText('value')).toBeDefined()
  expect(inspector.getByText(/"name": "bands"/u)).toBeDefined()
  expect(inspector.getByText('Staged')).toBeDefined()
  expect(inspector.getByTitle(artifact.sha256).textContent).toBe('SHA-256 eeeeeeeeeeee…eeee')
  fireEvent.click(inspector.getByRole('button', { name: 'Jump to artifact' }))
  expect(remote.onOpenArtifact).toHaveBeenCalledExactlyOnceWith(artifact)
  fireEvent.click(button('Open canvas'))
  expect(remote.onOpenCanvas).toHaveBeenCalledExactlyOnceWith(runId)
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
  setRun(snapshot('completed'))
  remote.getHardwareStatus.mockResolvedValueOnce(ok({ ...hardware, quarantinedGpuUuids: [] }))
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(view.getAllByText('Completed')).toHaveLength(2)
  expect(view.queryByText('GPU-abc123')).toBeNull()
  view.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(remote.listRuns).toHaveBeenCalledTimes(2)
})
