/** Session binding, workflow control fences and live resource readback. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { WorkflowArtifactId, WorkflowNodeId } from '../src/client/workflow-types.ts'
import { registerLiveWorkflowProvider } from '../src/client/tabs/workflow/live.ts'
import type { WorkflowRunId } from '../src/client/workflow-types.ts'

type Remote = TypertRemoteNamespaceMap['gisWorkflowDag']

it('provides authenticated Session-local controller callbacks from the GIS Host boot flag', async () => {
  vi.stubGlobal('__DSH_GIS_WORKFLOW_REFRESH_MS__', 80)
  const ctx = new Context()
  onTestFinished(async () => { vi.unstubAllGlobals(); await ctx.fiber.dispose() })
  const sessionId = brandString<SessionId>('session-one')
  const runId = brandString<WorkflowRunId>('run-one')
  const approveRun = vi.fn<Remote['approveRun']>()
  const startRun = vi.fn<Remote['startRun']>().mockResolvedValue({ ok: true, value: { queued: true } })
  const noGpu = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable' } as const
  const hardware = {
    backends: { cuda: noGpu, rocm: noGpu, mps: noGpu, cpu: noGpu },
    activeLeases: { count: 2, cpuThreads: 6, ramMiB: 256 }, quarantinedGpuUuids: ['GPU-a'],
  }
  const getHardwareStatus = vi.fn<Remote['getHardwareStatus']>().mockResolvedValue({ ok: true, value: hardware })
  const remote: Remote = {
    approveRun, startRun, getHardwareStatus,
    compareRuns: vi.fn<Remote['compareRuns']>(), exportRunComparison: vi.fn<Remote['exportRunComparison']>(),
    controlRun: vi.fn<Remote['controlRun']>(), createRun: vi.fn<Remote['createRun']>(),
    getRunSnapshot: vi.fn<Remote['getRunSnapshot']>(), listRuns: vi.fn<Remote['listRuns']>(),
    runSingleNode: vi.fn<Remote['runSingleNode']>(), saveRevision: vi.fn<Remote['saveRevision']>(),
    validateDraft: vi.fn<Remote['validateDraft']>(),
  }
  const openTabIn = vi.fn()
  const openResourceIn = vi.fn()
  ctx.provide('remote.gisWorkflowDag', remote)
  ctx.provide('remote', { gisWorkflowDag: remote })
  ctx.provide('sidebarRight', { openTabIn, openResourceIn })
  ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: { [sessionId]: { cwd: '/workspace' } } }) } })
  registerLiveWorkflowProvider(ctx)
  await vi.waitFor(() => { expect(ctx.get('sidebarRightWorkflow')?.refreshIntervalMs).toBe(80) })
  const controller = ctx.sidebarRightWorkflow.forSession(sessionId)
  expect(await controller.getHardwareStatus()).toEqual({ ok: true, value: { ok: true, value: hardware } })
  expect(getHardwareStatus).toHaveBeenCalledExactlyOnceWith(sessionId)
  await controller.runWorkflow(runId, { revision: 4, leaseGeneration: 8 })
  expect(startRun).toHaveBeenCalledExactlyOnceWith(sessionId, { runId, expectedRevision: 4, expectedLeaseGeneration: 8 })
  await controller.onOpenCanvas?.(runId)
  expect(openTabIn).toHaveBeenCalledExactlyOnceWith(sessionId, 'workflow-canvas', { params: { workflowRunId: runId } })
  await controller.onOpenArtifact?.({
    artifactId: brandString<WorkflowArtifactId>('artifact-one'), nodeId: brandString<WorkflowNodeId>('node-one'),
    artifactPath: 'results/grid.gpkg', sha256: 'a'.repeat(64), publicationState: 'published',
  })
  expect(openResourceIn).toHaveBeenCalledWith(sessionId, expect.stringMatching(/results\/grid\.gpkg$/u))
})
