/** Session binding, workflow control fences and live resource readback. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WorkflowRemoteSnapshot } from '@deepseek-ai/dsh-schedule/workflow-types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import GisWorkflowDagHost from '../../../schedule/schedule/src/workflow-dag-host.ts'
import type { WorkflowArtifactId, WorkflowNodeId, WorkflowRunId } from '../src/client/workflow-types.ts'
import { createLiveWorkflowController, registerLiveWorkflowProvider } from '../src/client/tabs/workflow/live.ts'

type Remote = Parameters<typeof createLiveWorkflowController>[0]

function mockRemote() {
  return {
    approveRun: vi.fn<Remote['approveRun']>(), startRun: vi.fn<Remote['startRun']>(),
    getHardwareStatus: vi.fn<Remote['getHardwareStatus']>(),
    compareRuns: vi.fn<Remote['compareRuns']>(), exportRunComparison: vi.fn<Remote['exportRunComparison']>(),
    controlRun: vi.fn<Remote['controlRun']>(), createRun: vi.fn<Remote['createRun']>(),
    getRunSnapshot: vi.fn<Remote['getRunSnapshot']>(), listRuns: vi.fn<Remote['listRuns']>(),
    getRunSummary: vi.fn<Remote['getRunSummary']>(), listNodeEvidence: vi.fn<Remote['listNodeEvidence']>(),
    runSingleNode: vi.fn<Remote['runSingleNode']>(), saveRevision: vi.fn<Remote['saveRevision']>(),
    validateDraft: vi.fn<Remote['validateDraft']>(),
  } satisfies Remote
}

it('provides authenticated Session-local controller callbacks from the GIS Host boot flag', async () => {
  vi.stubGlobal('__DSH_GIS_WORKFLOW_REFRESH_MS__', 80)
  const ctx = new Context()
  onTestFinished(async () => { vi.unstubAllGlobals(); await ctx.fiber.dispose() })
  const sessionId = brandString<SessionId>('session-one')
  const runId = brandString<WorkflowRunId>('run-one')
  const remote = mockRemote()
  const { approveRun, startRun, getHardwareStatus } = remote
  startRun.mockResolvedValue({ ok: true, value: { queued: true } })
  const noGpu = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable' } as const
  const hardware = {
    backends: { cuda: noGpu, rocm: noGpu, mps: noGpu, cpu: noGpu },
    activeLeases: { count: 2, cpuThreads: 6, ramMiB: 256 }, quarantinedGpuUuids: ['GPU-a'],
  }
  getHardwareStatus.mockResolvedValue({ ok: true, value: hardware })
  const openTabIn = vi.fn()
  const openResourceIn = vi.fn()
  ctx.provide('remote.gisWorkflowDag', remote)
  ctx.provide('sidebarRight', { openTabIn, openResourceIn })
  ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: { [sessionId]: { cwd: '/workspace' } } }) } })
  registerLiveWorkflowProvider(ctx)
  await vi.waitFor(() => { expect(ctx.get('sidebarRightWorkflow')?.refreshIntervalMs).toBe(80) })
  const controller = ctx.sidebarRightWorkflow.forSession(sessionId)
  expect(await controller.getHardwareStatus()).toEqual({ ok: true, value: { ok: true, value: hardware } })
  expect(getHardwareStatus).toHaveBeenCalledExactlyOnceWith(sessionId)
  const digests = { graphDigest: 'a'.repeat(64), paramsDigest: 'b'.repeat(64),
    assetSnapshotDigest: 'c'.repeat(64), budgetDigest: 'd'.repeat(64) }
  const observed = { revision: 4, leaseGeneration: 8 }
  const fence = { expectedRevision: 4, expectedLeaseGeneration: 8 }
  const displayReason = { en: 'Survey review', zh: '核对测量工作流' }
  const fanOutProgress = { total: 5, completed: 2, succeeded: 1, reused: 1, skipped: 1, failed: 1, aborted: 1, running: 0, pending: 0 }
  const node = { state: 'completed', toolName: null, attempt: 1, dirty: false, verified: true, diagnostic: null }
  const snapshot: WorkflowRemoteSnapshot = {
    run: { runId, workflowId: 'survey', name: 'Survey', state: 'awaiting_approval', ...observed, ...digests,
      approvedAt: null, approvedBy: null, queued: false, error: null, workflow: {
        schemaVersion: 'gis-workflow.v2', workflowId: 'survey', name: 'Survey', revision: 4, assetSnapshotDigest: digests.assetSnapshotDigest,
        budget: { maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxNodes: 6, maxFanOutItems: 5 },
        nodes: [{ nodeId: 'each', kind: 'fan_out', params: {} },
          { nodeId: 'stats', kind: 'reduce', params: { strategy: 'numeric-summary', strategyVersion: 1,
            skipPolicy: { skipBusinessErrors: [], allowAllSkipped: false } } }], edges: [],
      } },
    fence, displayReason, queued: false, ports: [], artifacts: [], samples: [],
    nodes: [{ ...node, nodeId: 'each', fanOutProgress, verifiedFacts: [] },
      { ...node, nodeId: 'stats', verifiedFacts: Object.entries({ mean: 0, completedCount: 2, skippedCount: 1, chartTruncated: true })
        .map(([name, value]) => ({ name, value, definition: name, unit: 'count', formulaVersion: '1',
          sourceField: 'summary.' + name, readbackHash: 'e'.repeat(64), sources: ['value'] })) }],
  }
  vi.mocked(remote.getRunSnapshot).mockResolvedValue({ ok: true, value: snapshot })
  const response = await controller.getRunSnapshot(runId)
  expect(response).toMatchObject({ ok: true, value: { ok: true, value: { ...digests, ...observed, displayReason,
    nodes: [{ fanOutProgress }, { kind: 'reduce', reduction: { mean: 0, completedCount: 2, skippedCount: 1, chartTruncated: true } }],
  } } })
  const light = { runId, workflowId: 'survey', state: 'awaiting_approval', ...observed, ...digests,
    fence, version: 'summary-version', queued: false, nodes: [{ ...node, nodeId: 'each', fanOutProgress }] } as const
  remote.getRunSummary.mockResolvedValueOnce({ ok: true, value: { ...light, nodes: [...light.nodes] } })
  await expect(controller.getRunSummary(runId)).resolves.toMatchObject({ ok: true, value: { ok: true, value: light } })
  expect(remote.getRunSummary).toHaveBeenCalledExactlyOnceWith(sessionId, runId)

  const nodeId = brandString<WorkflowNodeId>('each')
  const request = { offset: 25, scope: 'history' } as const
  const evidence = { runId, nodeId, version: 'evidence-version', items: [], nextOffset: null }
  remote.listNodeEvidence.mockResolvedValueOnce({ ok: true, value: evidence })
  await expect(controller.listNodeEvidence(runId, nodeId, request)).resolves.toEqual({ ok: true, value: { ok: true, value: evidence } })
  expect(remote.listNodeEvidence).toHaveBeenCalledExactlyOnceWith(sessionId, runId, nodeId, request)
  if (!response.ok || !response.value.ok) throw new Error('Missing workflow snapshot')
  const diagnostic = { location: { nodeId: 'each', file: 'tiles', row: 4, column: 1 }, conflict: { file: 'tiles', row: 2 } }
  const code = 'DUPLICATE_BATCH_KEY'
  remote.validateDraft.mockResolvedValue({ ok: false,
    error: new RemoteError('gis-workflow/refused', 'Duplicate key', { code, ...diagnostic }) })
  expect(await controller.validateDraft?.(response.value.value, snapshot.run.workflow))
    .toEqual({ ok: true, value: { ok: false, code, diagnostic } })
  approveRun.mockResolvedValue({ ok: true, value: snapshot })
  await controller.approveRun(runId, digests, observed)
  expect(approveRun).toHaveBeenCalledExactlyOnceWith(sessionId, { runId, ...digests, ...fence })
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

it('uses the existing comparison and CSV calls with the bound Session and baseline-first run IDs', async () => {
  const remote = mockRemote()
  const sessionId = brandString<SessionId>('comparison-session')
  const runIds = ['run-baseline', 'run-alternative'].map(id => brandString<WorkflowRunId>(id))
  const report = { runIds, rows: [] }
  const csv = 'group,metric,value\r\n'
  remote.compareRuns.mockResolvedValueOnce({ ok: true, value: report })
  remote.exportRunComparison.mockResolvedValueOnce({ ok: true, value: csv })
  const controller = createLiveWorkflowController(remote, sessionId, {})

  await expect(controller.compareRuns?.(runIds)).resolves.toEqual({ ok: true, value: { ok: true, value: report } })
  await expect(controller.exportRunComparison?.(runIds)).resolves.toEqual({ ok: true, value: { ok: true, value: csv } })
  expect(remote.compareRuns).toHaveBeenCalledExactlyOnceWith(sessionId, runIds)
  expect(remote.exportRunComparison).toHaveBeenCalledExactlyOnceWith(sessionId, runIds, 'csv')

  remote.compareRuns.mockResolvedValueOnce({ ok: false, error: new RemoteError('gis-workflow/refused', 'RUN_NOT_FOUND', { code: 'RUN_NOT_FOUND' }) })
  await expect(controller.compareRuns?.(runIds)).resolves.toEqual({ ok: true, value: { ok: false, code: 'RUN_NOT_FOUND', diagnostic: {} } })
})

it('routes CSV revision saves through the Host, which measures current files before committing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-csv-revision-'))
  const ctx = new Context()
  vi.stubEnv('GIS_RESOURCE_BROKER_DB', join(directory, 'broker.sqlite'))
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllEnvs()
      await rm(directory, { recursive: true, force: true })
    }
  })
  const sessionId = brandString<SessionId>('csv-session')
  const agent = { id: sessionId, session: { id: sessionId, header: { cwd: directory } } }
  ctx.provide('agents', { get: (id: SessionId) => id === sessionId ? agent : undefined })
  ctx.provide('gisAgentPlanning', {})
  await ctx.plugin(GisWorkflowDagHost, {
    databasePath: join(directory, 'workflows.sqlite'), maxMonitorProposals: 0, refreshIntervalMs: 2000,
  })
  const host = ctx.gisWorkflowDag
  const remote = mockRemote()
  remote.getRunSnapshot.mockImplementation(async (session, runId) => ({ ok: true, value: host.getRunSnapshot(session, runId) }))
  remote.validateDraft.mockImplementation(async (session, draft) => ({ ok: true, value: host.validateDraft(session, draft) }))
  remote.saveRevision.mockImplementation(async (session, draft) => ({ ok: true, value: await host.saveRevision(session, draft) }))
  const controller = createLiveWorkflowController(remote, sessionId, {})
  const file = join(directory, 'parcel.tif')
  await writeFile(file, 'initial')
  const content = [{ path: 'parcel.tif', sizeBytes: 1, kind: 'file', sha256: 'f'.repeat(64) }]
  const batch = {
    keyFields: ['site'], sources: { parcels: { columns: { site: 'string', file: 'path' }, inputs: { image: 'file' },
      csv: 'site,file\nNorth,parcel.tif' } }, content,
  }
  const workflow = {
    schemaVersion: 'gis-workflow.v2', workflowId: 'csv', name: 'CSV', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxWallClockSec: 10, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxNodes: 4, maxFanOutItems: 8 },
    nodes: [{ nodeId: 'files', kind: 'input', params: { dataType: 'scene[]', batch } }], edges: [],
  }
  const created = await host.createRun(sessionId, { workflow })
  const runId = brandString<WorkflowRunId>(created.run.runId)
  const result = await controller.getRunSnapshot(runId)
  if (!result.ok || !result.value.ok) throw new Error('Missing workflow snapshot')
  const run = result.value.value
  const revised = structuredClone(created.run.workflow)
  revised.revision++
  revised.name = 'Revised CSV'
  const node = revised.nodes[0]
  if (!node) throw new Error('Missing batch node')
  node.params.batch = batch

  await expect(controller.validateDraft?.(run, revised)).resolves.toMatchObject({ ok: true, value: { ok: true } })
  await unlink(file)
  await expect(controller.saveDraft?.(run, revised)).rejects.toMatchObject({ code: 'gis-workflow/refused',
    details: { code: 'INVALID_BATCH_FIELD', location: { field: 'params.batch.content' } } })
  expect(host.getRunSnapshot(sessionId, runId).run.revision).toBe(1)

  const replacement = Buffer.from('replacement bytes')
  await writeFile(file, replacement)
  await expect(controller.saveDraft?.(run, revised)).resolves.toEqual({ ok: true, value: { ok: true, value: 2 } })
  expect(remote.saveRevision).toHaveBeenLastCalledWith(sessionId, { runId, ...created.fence, workflow: revised })
  const persisted = host.getRunSnapshot(sessionId, runId).run.workflow.nodes[0]?.params.batch
  const sha256 = createHash('sha256').update(replacement).digest('hex')
  expect(persisted).toMatchObject({ content: [{ path: 'parcel.tif', sizeBytes: replacement.length, sha256 }] })
})
