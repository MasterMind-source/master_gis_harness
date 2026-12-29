/** Offline workflow persistence, lease takeover and guarded execution. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import Planning, { compileGisWorkflowV2, computeApprovalDigests, computeParamsDigest, workflowHardFaults } from '@deepseek-ai/dsh-gis-agent-planning'
import { ResourceBroker, superviseGpu, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { hardwareGuidance } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import * as Assets from '@deepseek-ai/dsh-gis-asset-registry'
import { matchesReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import * as Policy from '@deepseek-ai/dsh-gis-workbench-policy'
import Llm from '@deepseek-ai/dsh-llm'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Session from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'
import { workflowFanOutProgress } from '../src/workflow-batch-summary.ts'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'
import { GisWorkflowRunner, GisWorkflowStore, WorkflowRevMonitor, importFrozenWorkflowV1ToV2 } from '../src/index.ts'

const budget = { maxNodes: 12, maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 3 }
const base = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'review', name: 'Review', assetSnapshotDigest: 'none', budget, revision: 1,
  nodes: [{ kind: 'tool', nodeId: 'list', toolName: 'gis.asset.list', params: { verify: true } }], edges: [],
}
const edge = (fromNodeId, toNodeId) => ({ edgeId: toNodeId, fromNodeId, toNodeId, fromPort: 'output', toPort: 'input' })
const spatial = { declaredCrs: 'EPSG:26918', declaredUnit: 'meter' }
const fan = {
  ...base,
  nodes: [
    { nodeId: 'files', kind: 'input', ...spatial, params: { dataType: 'raster[]', items: ['a.tif', 'b.tif', 'c.tif'] } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'raster' } },
    { nodeId: 'inspect', kind: 'tool', toolName: 'raster.inspect', params: {} },
  ], edges: [edge('files', 'each'), edge('each', 'inspect')],
}
const vector = {
  ...base,
  nodes: [
    { nodeId: 'source', kind: 'input', ...spatial, params: { dataType: 'vector', path: 'in.gpkg' } },
    { nodeId: 'repair', kind: 'tool', toolName: 'vector.geometry.repair', params: { output: 'fixed.gpkg' } },
    { nodeId: 'buffer', kind: 'tool', toolName: 'vector.buffer', params: { output: 'buffer.gpkg', segments: 8 } },
    { nodeId: 'sink', kind: 'output', params: { dataType: 'vector' } },
  ], edges: [edge('source', 'repair'), edge('repair', 'buffer'), edge('buffer', 'sink')],
}
const initial = { expectedRevision: 1, expectedLeaseGeneration: 0 }
const stale = { code: 'STALE_REVISION_OR_LEASE' }
function workspace(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.workflow-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, path: join(root, 'workflow.sqlite') }
}
function result({ compiled, nodeId }) {
  const plan = compiled.nodePlans.find(p => p.node.nodeId === nodeId)
  return { nodeFingerprint: plan.nodeFingerprint, value: { output: { path: plan.node.params.output } },
    verified: true, verifiedFacts: [], artifacts: [] }
}
function open(t, path, execute = async (_agent, request) => result(request), agent = {}) {
  const runner = new GisWorkflowRunner(path, agent, execute)
  t.after(() => runner.close())
  return runner
}
function approve(runner, runId, workflow, fence = initial) {
  return runner.approveRun(runId, { ...computeApprovalDigests(workflow), approvedBy: 'reviewer', ...fence })
}
function ready(runner, workflow = base) {
  const id = runner.createRun(workflow)
  approve(runner, id, workflow)
  return { id, fence: runner.acquireLease(id, 'host', initial) }
}

test('SQLite persists workflow and audit tables with WAL, FULL sync and enforced foreign keys', (t) => {
  const { path } = workspace(t)
  const store = new GisWorkflowStore(path)
  const id = store.createRun(base)
  try {
    for (const [key, expected] of Object.entries({ journal_mode: 'wal', synchronous: 2, foreign_keys: 1, busy_timeout: 250, user_version: 4 })) {
      assert.equal(Object.values(store.db.prepare('PRAGMA ' + key).get())[0], expected)
    }
  } finally {
    store.close()
  }
  const db = new DatabaseSync(path)
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name),
      ['workflow_artifacts', 'workflow_nodes', 'workflow_revisions', 'workflow_runs', 'workflow_samples', 'workflow_step_receipts'])
    assert.equal(db.prepare('SELECT state FROM workflow_runs WHERE run_id=?').get(id).state, 'awaiting_approval')
  } finally { db.close() }
})

test('v1 binds reviewed spatial inputs and rejects missing contracts, CRS and unit declarations', async (t) => {
  const frozen = {
    version: 'workflow.v1', source: { sessionId: 's', eventCount: 2, sha256: 'a'.repeat(64), verified: true },
    binding: { type: 'workspace-file', placeholder: '$sample', original: 'r.tif' },
    steps: [{ callId: 'inspect', tool: 'raster.inspect', expect: 'success', parameters: { input: '$sample' } }],
  }
  const options = { workflowId: 'import', name: 'Imported', assetSnapshotDigest: 'none', budget, declarations: { inspect: spatial } }
  const plan = importFrozenWorkflowV1ToV2(frozen, options)
  assert.deepEqual(compileGisWorkflowV2(plan.workflow), plan)
  assert.throws(() => importFrozenWorkflowV1ToV2(frozen, { ...options, declarations: {} }), { code: 'UNDECLARED_CRS' })
  assert.throws(() => importFrozenWorkflowV1ToV2(frozen, { ...options, declarations: { inspect: { declaredCrs: 'EPSG:26918' } } }),
    { code: 'UNDECLARED_UNIT' })
  const runner = open(t, workspace(t).path, async (_, request) => {
    assert.equal(request.bindings.input, 'r.tif')
    return result(request)
  })
  const id = runner.importV1Run(frozen, options)
  approve(runner, id, plan.workflow)
  assert.equal((await runner.startRun(id, runner.acquireLease(id, 'owner', initial))).run.state, 'completed')
  frozen.steps.push({ ...frozen.steps[0], callId: 'other', tool: 'unreviewed.tool' })
  assert.throws(() => runner.importV1Run(frozen, options), { code: 'UNDECLARED_WORKFLOW_CONTRACT' })
})

test('approval verifies every digest and every execution entry enforces the approval gate', async (t) => {
  const runner = open(t, workspace(t).path)
  const id = runner.createRun(base)
  const digests = computeApprovalDigests(base)
  for (const field of Object.keys(digests)) {
    assert.throws(() => runner.approveRun(id, { ...digests, [field]: 'b'.repeat(64), approvedBy: 'operator', expectedRevision: 1 }),
      { code: 'APPROVAL_DIGEST_MISMATCH' })
  }
  assert.throws(() => runner.acquireLease(id, 'owner', initial), { code: 'APPROVAL_REQUIRED' })
  for (const action of [() => runner.startRun(id, initial), () => runner.resumeRun(id, initial),
    () => runner.runSingleNode(id, 'list', initial)]) await assert.rejects(action(), { code: 'APPROVAL_REQUIRED' })
  assert.equal(runner.getRunSnapshot(id).run.state, 'awaiting_approval')
  runner.approveRun(id, { ...digests, expectedRevision: 1, approvedBy: 'operator' })
  const fence = runner.acquireLease(id, 'owner', initial)
  runner.db.prepare("UPDATE workflow_runs SET workflow_json=json_set(workflow_json,'$.budget.maxCpuThreads',2)").run()
  await assert.rejects(runner.startRun(id, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.deepEqual(runner.getRunSnapshot(id).run.error, { code: 'APPROVAL_DIGEST_MISMATCH', kind: 'hard_fault' })
  assert.equal(runner.getRunSnapshot(id).run.approvalId, null)
})

test('fan-out checkpoints one item at a time and a reopened runner skips completed samples', async (t) => {
  const { path } = workspace(t)
  const seen = []
  let active = 0
  async function execute(_, request) {
    assert.equal(++active, 1)
    seen.push(request.bindings.input)
    await Promise.resolve()
    if (seen.length === 1) runner.pauseRun(id, fence)
    active--
    return result(request)
  }
  const runner = new GisWorkflowRunner(path, {}, execute)
  const { id, fence } = ready(runner, fan)
  const paused = await runner.runToCompletion(id, fence)
  assert.equal(paused.run.state, 'paused')
  const progress = workflowFanOutProgress(paused)
  for (const node of ['each', 'inspect']) {
    assert.deepEqual(progress.get(node),
      { total: 3, completed: 1, succeeded: 1, reused: 0, skipped: 0, failed: 0, aborted: 0, pending: 2, running: 0 })
  }
  assert.deepEqual(paused.samples.map(s => [s.nodeId, s.state]), [['each', 'completed'], ['inspect', 'completed']])
  runner.close()
  const second = open(t, path, execute)
  const complete = await second.resumeRun(id, second.acquireLease(id, 'second', fence))
  assert.equal(complete.run.state, 'completed')
  assert.equal(complete.samples.length, 6)
  const { receipts } = second.exportRunReceipts(id)
  assert.equal(receipts.length, 7)
  assert.equal(new Set(receipts.map(row => row.receiptDigest)).size, 7)
  assert.equal(new Set(second.listStepReceipts(id, 'inspect').map(row => row.inputDigest)).size, 3)
  for (const key of ['0', '1', '2']) {
    const each = second.getStepReceipt(id, 'each', key)
    assert.deepEqual(each.upstreamReceiptDigests, [receipts[0].receiptDigest])
    assert.deepEqual(second.getStepReceipt(id, 'inspect', key).upstreamReceiptDigests, [each.receiptDigest])
  }
  assert.deepEqual(seen, ['a.tif', 'b.tif', 'c.tif'])
  assert.deepEqual(complete.activeLease, { ownerId: 'second', revision: 1, leaseGeneration: 2 })
  const limited = ready(second, { ...fan, budget: { ...budget, maxFanOutItems: 2 } })
  await assert.rejects(second.startRun(limited.id, limited.fence), { code: 'BUDGET_EXCEEDED' })
  assert.equal(second.getRunSnapshot(limited.id).samples.length, 0)
  assert.equal(seen.length, 3)
})

test('a new lease fences a pending sample and all late lifecycle writes', async (t) => {
  const { path } = workspace(t)
  const second = open(t, path)
  let next
  const first = open(t, path, async (_, request) => {
    next = second.acquireLease(id, 'second', fence)
    return result(request)
  })
  const { id, fence } = ready(first, fan)
  await assert.rejects(first.runToCompletion(id, fence), stale)
  assert.equal(second.getRunSnapshot(id).samples.at(-1).state, 'pending')
  for (const fn of [() => first.pauseRun(id, fence), () => first.cancelRun(id, fence),
    () => first.acquireLease(id, 'third', fence), () => first.updateWorkflowRevision(id, fan, fence)]) assert.throws(fn, stale)
  assert.equal((await second.resumeRun(id, next)).run.state, 'completed')
})

test('rev+1 keeps clean upstream work, fences old revisions and bounds approval reuse', async (t) => {
  const seen = []
  const runner = open(t, workspace(t).path, async (_, request) => {
    seen.push([request.nodeId, request.bindings.input])
    return result(request)
  })
  const { id, fence } = ready(runner, vector)
  await assert.rejects(runner.runSingleNode(id, 'buffer', fence), { code: 'NODE_NOT_READY' })
  assert.equal((await runner.runSingleNode(id, 'source', fence)).run.state, 'ready')
  await runner.runToCompletion(id, fence)
  const edited = structuredClone(vector)
  edited.nodes[2].params.segments = 16
  const rev2 = runner.updateWorkflowRevision(id, edited, { ...fence, preserveApprovalIfSafe: true })
  assert.throws(() => runner.cancelRun(id, fence), stale)
  const snapshot = runner.getRunSnapshot(id)
  assert.equal(snapshot.run.revision, 2)
  assert.deepEqual(snapshot.nodes.map(node => node.state), ['completed', 'completed', 'dirty', 'dirty'])
  await runner.runToCompletion(id, rev2)
  assert.deepEqual(seen, [['repair', 'in.gpkg'], ['buffer', { path: 'fixed.gpkg' }], ['buffer', { path: 'fixed.gpkg' }]])
  const history = runner.listStepReceipts(id, 'buffer')
  assert.deepEqual(history.map(step => step.revision), [1, 2])
  assert.equal(history[0].inputDigest, history[1].inputDigest)
  assert.notEqual(history[0].paramsDigest, history[1].paramsDigest)
  const current = runner.exportRunReceipts(id)
  assert.deepEqual(current.receipts.map(step => step.revision), [1, 1, 2, 2])
  assert.deepEqual(current.receipts.at(-1).upstreamReceiptDigests, [history[1].receiptDigest])
  edited.nodes[2].params.segments = 999
  const rev3 = runner.updateWorkflowRevision(id, edited, { ...rev2, preserveApprovalIfSafe: true })
  await assert.rejects(runner.resumeRun(id, rev3), { code: 'APPROVAL_REQUIRED' })
  approve(runner, id, edited, rev3)
  const rev4 = runner.updateWorkflowRevision(id, { ...edited, assetSnapshotDigest: 'a'.repeat(64) },
    { ...rev3, preserveApprovalIfSafe: true })
  assert.equal(runner.getRunSnapshot(id).nodes.every(node => node.state === 'dirty'), true)
  await assert.rejects(runner.runSingleNode(id, 'source', rev4), { code: 'APPROVAL_REQUIRED' })
})

test('publication recovers either side of rename and rolls back mismatches without overwriting', (t) => {
  const { root, path } = workspace(t)
  const first = new GisWorkflowStore(path)
  const { id, fence } = ready(first)
  const stagedPath = join(root, 'stage')
  const targetPath = join(root, 'final')
  const sha256 = createHash('sha256').update('verified').digest('hex')
  writeFileSync(stagedPath, 'verified')
  const request = { ...fence, stagedPath, targetPath, nodeId: 'list' }
  const artifactId = first.recordPublicationIntent(id, request)
  assert.equal(existsSync(targetPath), false)
  assert.throws(() => first.updateWorkflowRevision(id, base, fence), { code: 'PUBLICATION_PENDING' })
  first.close()
  const second = open(t, path)
  const interrupted = second.getRunSnapshot(id)
  assert.deepEqual(interrupted.run.publicationIntent, interrupted.nodes[0].publicationIntent)
  assert.equal(interrupted.artifacts[0].publicationState, 'intent_recorded')
  assert.equal(interrupted.artifacts[0].artifactId, artifactId)
  assert.equal(interrupted.artifacts[0].sha256, sha256)
  const partial = join(root, '.workflow-' + artifactId + '.tmp')
  writeFileSync(partial, 'incomplete')
  const next = second.acquireLease(id, 'new-owner', fence)
  assert.throws(() => second.reconcilePublicationIntents(id, fence), stale)
  assert.equal(second.getRunSnapshot(id).run.publicationIntent, null)
  assert.equal(existsSync(partial), false)
  assert.equal(createHash('sha256').update(readFileSync(targetPath)).digest('hex'), sha256)
  assert.equal(second.getRunSnapshot(id).artifacts[0].publicationState, 'published')
  assert.equal(second.reconcilePublicationIntents(id), null)
  second.recordPublicationIntent(id, { ...request, ...next })
  writeFileSync(stagedPath, 'changed')
  assert.equal(second.reconcilePublicationIntents(id), 'published')
  assert.throws(() => second.publishArtifact(id, { ...request, ...next }), { code: 'PUBLICATION_CONFLICT' })
  assert.equal(second.getRunSnapshot(id).artifacts.at(-1).publicationState, 'rolled_back')
  assert.equal(readFileSync(targetPath, 'utf8'), 'verified')
  const other = join(root, 'other')
  const published = second.publishArtifact(id, { ...request, ...next, targetPath: other })
  assert.equal(second.getRunSnapshot(id).artifacts.at(-1).artifactId, published)
  assert.equal(readFileSync(other, 'utf8'), 'changed')
})

test('real planning service executes an admitted asset tool and persists verified facts from both projections', async (t) => {
  const { root: home, path } = workspace(t)
  const workspaceRoot = join(home, 'work')
  const importRoot = join(home, 'imports')
  const dir = join(home, 'profiles', 'local')
  mkdirSync(workspaceRoot)
  mkdirSync(importRoot)
  initProfile(dir, [])
  const ctx = new Context()
  let handle
  try {
    ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
    ctx.provide('profileContext', { name: 'local', dir, home, cwd: workspaceRoot, startedBundles: [], overlays: [],
      patchPath: join(dir, 'cordis.patch.yml') })
    await ctx.plugin(Loader)
    for (const service of [Session, Projections, Prompt, Tools, Native, Llm, AgentRegistry, AgentLoop, PluginManager, Planning]) {
      await ctx.plugin(service)
    }
    await ctx.plugin(SandboxPolicy, { workspaceRoot, mode: 'workspace-write' })
    await ctx.plugin(Activation, { schemaVersion: 1, revision: 'local',
      entries: [{ id: 'gis-asset-registry', binding: null, requires: [], optional: [], readiness: 'ready' }] })
    await ctx.plugin(Assets, { root: join(home, 'registry'), importRoot })
    await ctx.plugin(Policy, { workspaceRoot })
    handle = await ctx.agents.create({ sessionId: 'session', meta: { cwd: workspaceRoot },
      agentOptions: { provider: 'fixture', model: 'offline' } })
    const gate = ctx.gisPluginActivation.gateSessionTool(handle.agent, 'gis.asset.list')
    assert.ok(gate.confirm(new AbortController().signal))
    const service = ctx.gisAgentPlanning
    const runner = open(t, path, service.executeWorkflowNode.bind(service), handle.agent)
    const { id, fence } = ready(runner, { ...base, assetSnapshotDigest: (await ctx.gisAssetRegistry.list(true)).assetSnapshotDigest })
    const completed = await runner.startRun(id, fence)
    assert.equal(completed.nodes[0].verified, true)
    const fact = completed.verifiedFacts.find(f => f.name === 'integrityVerified')
    assert.equal(fact.value, true)
    assert.deepEqual(fact.sources, ['content', 'value'])
    assert.equal(ctx.logger.buffer.findLast(entry => entry.name === 'gis.workflow.node').args[0].runId, id)
    ctx.provide('approval', { request: async ({ reason }) => {
      assert.match(reason, /Approve GIS workflow review revision 1/)
      return 'allowed-once'
    } })
    const brokerPath = join(home, 'broker.sqlite')
    const priorBrokerPath = process.env.GIS_RESOURCE_BROKER_DB
    process.env.GIS_RESOURCE_BROKER_DB = brokerPath
    t.after(() => {
      if (priorBrokerPath === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = priorBrokerPath
    })
    const backend = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable', devices: [], runnableDevices: [] }
    const profile = { cpu: { logicalCores: 4, availableCores: 4, arch: 'x64', platform: 'linux' },
      ram: { totalMiB: 1024, availableMiB: 1024 }, sandbox: { mode: 'L1_BWRAP', bwrap: true, oci: false, gpuPassthrough: false },
      backends: { cpu: { ...backend, detected: true, runnableInSandbox: true, isolationTier: 'cpu_only' },
        cuda: backend, mps: backend, rocm: backend } }
    ctx.provide('gisHardwareAdvisor', { probe: async () => profile, guidance: async () => hardwareGuidance(profile) })
    const broker = new ResourceBroker(brokerPath, () => profile)
    t.after(() => broker.close())
    const worker = join(home, 'limits.py')
    writeFileSync(worker, `import os, resource
assert resource.getrlimit(resource.RLIMIT_AS) == (512 << 20, 512 << 20)
assert all(os.environ[key] == '1' for key in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'GDAL_NUM_THREADS'))
assert os.environ['GDAL_CACHEMAX'] == '64'
open('/output/result', 'w').write('bounded')
`)
    const boundedRun = ready(runner, { ...base, budget: { ...budget, maxRamMiB: 512 } })
    const peer = open(t, path)
    const states = []
    const record = runner.recordPublicationIntent.bind(runner)
    const observe = t.mock.method(runner, 'recordPublicationIntent', (runId, request) => {
      const artifactId = record(runId, request)
      const snapshot = peer.getRunSnapshot(runId)
      const intent = snapshot.run.publicationIntent
      assert.equal(intent.leaseGeneration, boundedRun.fence.expectedLeaseGeneration)
      assert.equal(intent.revision, boundedRun.fence.expectedRevision)
      assert.equal(existsSync(intent.targetPath), false)
      assert.equal(readFileSync(intent.stagedPath, 'utf8'), 'bounded')
      assert.equal(intent.sha256, createHash('sha256').update('bounded').digest('hex'))
      states.push(snapshot.artifacts[0].publicationState)
      return artifactId
    })
    const list = ctx.gisAssetRegistry.list.bind(ctx.gisAssetRegistry)
    const probe = t.mock.method(ctx.gisAssetRegistry, 'list', async verify => {
      const signal = AbortSignal.timeout(10000)
      await assert.rejects(superviseGpu({}, signal, assert.fail), { code: 'BUDGET_GPU_DISALLOWED' })
      await withSandbox({ root: workspaceRoot, worker, inputs: [], inputBytes: 1, outputBytes: 128, stdoutBytes: 512,
        governance: { cpuThreads: 8, gdalCacheMiB: 300 }, destination: { path: 'boundedRun.txt', directory: false, files: ['result'] } },
      signal, async job => {
        const [lease] = broker.getBrokerSnapshot().leases
        assert.equal(lease.runId, boundedRun.id)
        assert.equal(lease.ramMiB, 512)
        assert.equal(lease.cpuThreads, 1)
        await job.run({})
      })
      states.push(peer.getRunSnapshot(boundedRun.id).artifacts[0].publicationState)
      return list(verify)
    })
    const bounded = await runner.startRun(boundedRun.id, boundedRun.fence)
    assert.equal(bounded.run.state, 'completed')
    assert.deepEqual(states, ['intent_recorded', 'published'])
    assert.equal(readFileSync(join(workspaceRoot, 'boundedRun.txt'), 'utf8'), 'bounded')
    probe.mock.restore()
    observe.mock.restore()
    const reservation = broker.reserve(broker.estimate('standard', { cpuThreads: 1, ramMiB: 64 }))
    assert.equal(reservation.ok, true)
    const bridge = join(home, 'workflow-profile-fixture.mjs')
    writeFileSync(bridge, 'export default function apply() {}\n')
    await ctx.loader.create({ id: 'gis-context-bridge', name: pathToFileURL(bridge).href,
      config: { packRevision: 'a'.repeat(64), bundleVersion: '15.0.0' } })
    const entry = process.argv[1]
    try {
      process.argv[1] = join(import.meta.dirname, '../../../../apps/cli/src/bin.ts')
      await ctx.loader.create({ id: 'workflow-host', config: { databasePath: path },
        name: new URL('../src/workflow-dag-host.ts', import.meta.url).href })
      await ctx.loader.await()
    } finally {
      process.argv[1] = entry
    }
    await ctx.loader.create({ id: 'workflow-tools',
      name: new URL('../../../gis/agent-planning/src/workflow-dag.ts', import.meta.url).href })
    await ctx.loader.await()

    const agent = handle.agent
    const host = ctx.gisWorkflowDag
    assert.ok(host)
    const bootRows = []
    ctx.emit('webserver/index-inject', bootRows)
    assert.deepEqual(bootRows, [{ kind: 'global', name: '__DSH_GIS_WORKFLOW_REFRESH_MS__', value: 2000 }])
    const toolNames = ['approve', 'control', 'create', 'import_v1', 'propose_revision', 'run', 'run_node', 'status', 'validate']
    assert.deepEqual([...ctx.tools.view(agent).visible.keys()].filter(name => name.startsWith('gis.workflow.')).sort(),
      toolNames.map(name => 'gis.workflow.' + name), JSON.stringify(ctx.logger.buffer.filter(entry => entry.type === 'error').flatMap(entry => entry.args)))
    async function invoke(action, input, ok = true) {
      const name = 'gis.workflow.' + action
      const callId = ToolCallId('workflow-' + action)
      const { results } = await ctx.tools.execute({ agent, signal: new AbortController().signal, maxParallelToolCalls: 1,
        calls: [{ type: 'tool-call', name, id: callId, arguments: JSON.stringify(input) }] })
      const { result } = results[0]
      assert.equal(result.isError, false, result.error?.message)
      assert.equal(result.value.tool, name)
      assert.equal(result.value.receiptVersion, 'gis.receipt.v2')
      assert.equal(result.value.success, ok, result.value.readback.diagnostic?.code)
      assert.equal(matchesReceiptV2(result.value), true)
      assert.equal(matchesReceiptV2({ ...result.value, success: !ok }), false)
      assert.equal(result.value.verifiedFacts[0].value, ok)
      assert.match(result.value.verifiedFacts[0].readbackHash, /^[a-f0-9]{64}$/)
      assert.equal(JSON.parse(result.content[0].text).receiptVersion, 'gis.receipt.v2')
      return result.value.readback
    }
    const workflow = { ...base, assetSnapshotDigest: (await ctx.gisAssetRegistry.list(true)).assetSnapshotDigest }
    const created = await invoke('create', { workflow })
    const runId = created.runId
    const fenceFor = () => ({ runId, ...host.getRunSnapshot(agent.session.id, runId).fence })
    const valid = await invoke('validate', { workflow, runId })
    assert.equal(valid.graphDigest, created.graphDigest)
    assert.equal(valid.dirtyNodes[0].status, 'dirty')
    const invalid = await invoke('validate', { workflow: { ...workflow, nodes: [{ ...workflow.nodes[0], toolName: 'missing' }] }, runId }, false)
    assert.equal(invalid.diagnostic.code, 'UNDECLARED_WORKFLOW_CONTRACT')
    const malformed = await invoke('validate', {
      workflow: { ...workflow, name: false, revision: 'private-revision', 'private-key': 'private-value' }, runId,
    }, false)
    assert.equal(malformed.diagnostic.code, 'INVALID_WORKFLOW')
    assert.deepEqual(malformed.diagnostic.issues.map(issue => issue.field), ['name', 'revision', undefined])
    assert.doesNotMatch(JSON.stringify(malformed), /private/u)
    assert.equal(host.getRunSnapshot(agent.session.id, runId).run.revision, 1)
    assert.throws(() => host.getRunSnapshot('other-session', runId), remoteRefusal('RUN_NOT_FOUND'))
    assert.deepEqual(host.listRuns(agent.session.id).map(run => run.runId), [runId])
    assert.deepEqual(host.listRuns('other-session'), [])
    const status = await host.getHardwareStatus(agent.session.id, new AbortController().signal)
    assert.equal(status.backends.cpu.runnableInSandbox, true)
    assert.deepEqual(status.activeLeases, { count: 1, cpuThreads: 1, ramMiB: 64 })
    const draftRun = await host.createRun(agent.session.id, { workflow })
    const edited = { ...workflow, revision: 2, nodes: [{ ...workflow.nodes[0], params: { verify: false } }] }
    const request = { runId: draftRun.run.runId, ...draftRun.fence, workflow: edited }
    const preview = host.validateDraft(agent.session.id, request)
    assert.equal(preview.paramsDigest, computeApprovalDigests(edited).paramsDigest)
    assert.equal(preview.dirtyNodes[0].status, 'dirty')
    await assert.rejects(host.saveRevision('other-session', request), remoteRefusal('RUN_NOT_FOUND'))
    assert.equal((await host.saveRevision(agent.session.id, request)).expectedRevision, 2)
    await assert.rejects(host.saveRevision(agent.session.id, request), remoteRefusal('STALE_REVISION_OR_LEASE'))
    assert.equal(host.getRunSnapshot(agent.session.id, draftRun.run.runId).run.state, 'awaiting_approval')


    const approved = await invoke('approve', { ...fenceFor(), ...computeApprovalDigests(workflow) })
    assert.equal(approved.state, 'ready')
    const wait = Promise.withResolvers()
    const busy = agent.runMaintenance(() => wait.promise)
    try {
      assert.equal((await invoke('run_node', { ...fenceFor(), nodeId: 'list' })).queued, true)
      assert.equal((await invoke('status', { runId })).state, 'ready')
    } finally {
      wait.resolve()
      await busy
    }
    async function settled(id, state) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const current = host.getRunSnapshot(agent.session.id, id)
        if (current.run.state === state && !current.queued) return current
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.fail('Workflow did not reach ' + state)
    }
    assert.equal((await settled(runId, 'completed')).nodes[0].verified, true)
    assert.throws(() => host.exportRunReceipts('other-session', runId), { code: 'RUN_NOT_FOUND' })
    const bundle = host.exportRunReceipts(agent.session.id, runId)
    assert.equal(bundle.state, 'completed')
    assert.equal(bundle.receipts[0].toolName, 'gis.asset.list')
    assert.ok(bundle.receipts[0].metadata.producerReceiptDigests.length)
    const successor = await invoke('propose_revision', { ...fenceFor(), rationale: 'Check inventory without verifying files',
      workflow: { ...workflow, nodes: [{ ...workflow.nodes[0], params: { verify: false } }] } })
    assert.equal(successor.state, 'awaiting_approval')
    assert.equal(successor.revision, 2)
    assert.equal((await invoke('control', { ...fenceFor(), action: 'cancel' })).state, 'cancelled')

    const imported = await invoke('import_v1', {
      workflow: { version: 'workflow.v1', source: { sessionId: agent.session.id, eventCount: 2, sha256: 'a'.repeat(64), verified: true },
        binding: { type: 'workspace-file', placeholder: '$sample', original: 'r.tif' },
        steps: [{ callId: 'inspect', tool: 'raster.inspect', expect: 'success', parameters: { input: '$sample' } }] },
      options: { workflowId: 'imported', name: 'Imported', assetSnapshotDigest: 'none', budget, declarations: { inspect: spatial } },
    })
    assert.equal(imported.state, 'awaiting_approval')
    const whole = await invoke('create', { workflow })
    const wholeFence = { runId: whole.runId, ...initial }
    await invoke('approve', { ...wholeFence, ...computeApprovalDigests(workflow) })
    assert.equal((await invoke('run', wholeFence)).queued, true)
    await settled(whole.runId, 'completed')
    ctx.loader.remove('workflow-tools')
    await ctx.loader.await()
    assert.equal(ctx.tools.get('gis.workflow.status', agent), undefined)
    ctx.loader.remove('workflow-host')
    await ctx.loader.await()

  } finally {
    await handle?.dispose()
    await ctx.fiber.dispose()
    for (const item of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
  }
})

test('revision change during dispatch refuses the old completion even if the caller replaces its counters', async (t) => {
  const runner = open(t, workspace(t).path, async (_, request) => {
    Object.assign(fence, runner.updateWorkflowRevision(id, base, fence))
    return result(request)
  })
  const { id, fence } = ready(runner)
  await assert.rejects(runner.startRun(id, fence), stale)
  const { run, nodes } = runner.getRunSnapshot(id)
  assert.equal(run.state, 'awaiting_approval')
  assert.equal(nodes[0].state, 'dirty')
})

test('cancellation fences the in-flight sample and unverified evidence stops the DAG', async (t) => {
  const runner = open(t, workspace(t).path, async (_, request, signal) => {
    runner.cancelRun(id, fence)
    assert.equal(signal.aborted, true)
    return result(request)
  })
  const { id, fence } = ready(runner, fan)
  await assert.rejects(runner.startRun(id, fence), { code: 'INVALID_STATE' })
  assert.equal(runner.getRunSnapshot(id).samples.at(-1).state, 'cancelled')
  const second = open(t, workspace(t).path, async (_, request) => ({
    ...result(request), verified: false, diagnostic: 'MISSING_VERIFIED_FACTS',
  }))
  const task = ready(second, vector)
  await assert.rejects(second.startRun(task.id, task.fence), { code: 'UNVERIFIED_RESULT' })
  const snapshot = second.getRunSnapshot(task.id)
  assert.equal(snapshot.run.state, 'failed')
  assert.equal(snapshot.nodes[1].diagnostic, 'MISSING_VERIFIED_FACTS')
  assert.equal(snapshot.nodes[2].attempt, 0)
})

function proposal(segments, next = vector) {
  const workflow = structuredClone(next)
  workflow.nodes[2].params.segments = segments
  return { workflow, rationale: 'Refine buffer geometry' }
}

test('every declared hard fault takes precedence over an AI proposal and fences stale observations', t => {
  const store = open(t, workspace(t).path)
  const monitor = new WorkflowRevMonitor(store)
  for (const code of workflowHardFaults) {
    const { id, fence } = ready(store, vector)
    assert.deepEqual(monitor.review(id, fence, { hardFault: code, proposal: proposal(16) }),
      { kind: 'hard_fault', code, persisted: true })
    const snapshot = store.getRunSnapshot(id)
    assert.equal(snapshot.run.state, 'failed')
    assert.equal(snapshot.run.revision, 1)
    assert.deepEqual(snapshot.run.error, { code, kind: 'hard_fault' })
    assert.deepEqual(snapshot.revisionAudit, [])
    assert.throws(() => monitor.review(id, fence, { proposal: proposal(16) }), { code: 'INVALID_STATE' })
  }
  const { id, fence } = ready(store, vector)
  const current = store.acquireLease(id, 'other', fence)
  assert.deepEqual(monitor.review(id, fence, { hardFault: 'GPU_QUARANTINED', proposal: proposal(16) }),
    { kind: 'hard_fault', code: 'STALE_REVISION_OR_LEASE', persisted: false })
  assert.deepEqual(store.getRunSnapshot(id).fence, current)
  assert.equal(store.getRunSnapshot(id).run.state, 'ready')

  const corrupt = ready(store, vector)
  store.db.prepare("UPDATE workflow_runs SET graph_digest='mismatch' WHERE run_id=?").run(corrupt.id)
  assert.deepEqual(monitor.review(corrupt.id, corrupt.fence, { proposal: proposal(16) }),
    { kind: 'hard_fault', code: 'APPROVAL_DIGEST_MISMATCH', persisted: true })
  assert.equal(store.getRunSnapshot(corrupt.id).run.revision, 1)
  assert.deepEqual(store.getRunSnapshot(corrupt.id).revisionAudit, [])
})

test('a hard fault aborts the active node and prevents later dispatch', async t => {
  const entered = Promise.withResolvers()
  const store = open(t, workspace(t).path, async (_agent, request, signal) => {
    const stop = Promise.withResolvers()
    signal.addEventListener('abort', () => stop.resolve(), { once: true })
    entered.resolve(request.nodeId)
    await stop.promise
    return result(request)
  })
  const { id, fence } = ready(store, vector)
  const pending = store.startRun(id, fence)
  assert.equal(await entered.promise, 'repair')
  const monitor = new WorkflowRevMonitor(store)
  assert.equal(monitor.review(id, fence, { hardFault: 'GPU_QUARANTINED', proposal: proposal(16) }).kind, 'hard_fault')
  await assert.rejects(pending, { code: 'INVALID_STATE' })
  const snapshot = store.getRunSnapshot(id)
  assert.deepEqual(snapshot.run.error, { code: 'GPU_QUARANTINED', kind: 'hard_fault', nodeId: 'repair' })
  assert.equal(snapshot.nodes.find(node => node.nodeId === 'buffer').attempt, 0)
  assert.equal(snapshot.run.revision, 1)
})

test('whitelisted revisions preserve approval and the proposal cap survives a new monitor', t => {
  const { path } = workspace(t)
  const store = open(t, path)
  const { id, fence } = ready(store, vector)
  let current = fence
  for (const segments of [16, 24, 32, 48, 64]) {
    const decision = new WorkflowRevMonitor(store).review(id, current, { proposal: proposal(segments) })
    assert.equal(decision.kind, 'continued')
    assert.equal(decision.snapshot.run.state, 'ready')
    assert.equal(decision.snapshot.run.approvedBy, 'reviewer')
    const audit = decision.snapshot.revisionAudit.at(-1)
    assert.equal(audit.proposedBy, 'monitor')
    assert.equal(audit.rationale, 'Refine buffer geometry')
    assert.equal(audit.changedParams[0].nodeId, 'buffer')
    assert.equal(audit.changedParams[0].after.segments, segments)
    assert.equal(audit.before.graphDigest, audit.after.graphDigest)
    assert.notEqual(audit.before.paramsDigest, audit.after.paramsDigest)
    assert.equal(audit.revision, current.expectedRevision + 1)
    current = decision.snapshot.fence
  }
  const reopened = open(t, path)
  assert.throws(() => new WorkflowRevMonitor(reopened).review(id, current, { proposal: proposal(8) }),
    { code: 'MONITOR_BUDGET_EXHAUSTED' })
  assert.equal(GisWorkflowDagHost.Config({ databasePath: path }).maxMonitorProposals, 5)
  assert.throws(() => GisWorkflowDagHost.Config({ databasePath: path, maxMonitorProposals: 6 }))
  assert.throws(() => new WorkflowRevMonitor(reopened, 6))
  assert.throws(() => reopened.updateWorkflowRevision(id, proposal(8).workflow, {
    ...current, monitor: { maxProposals: 99, rationale: 'Attempt to bypass the lifetime cap' },
  }), { code: 'MONITOR_BUDGET_EXHAUSTED' })
  assert.equal(reopened.getRunSnapshot(id).run.revision, 6)
  assert.equal(reopened.getRunSnapshot(id).revisionAudit.length, 5)
})

test('unlisted values, topology, assets and budget edits require fresh approval', t => {
  const store = open(t, workspace(t).path)
  const monitor = new WorkflowRevMonitor(store)
  const cases = [
    [proposal(999), false],
    [proposal(16, { ...vector, assetSnapshotDigest: 'b'.repeat(64) }), false],
    [proposal(16, { ...vector, budget: { ...vector.budget, maxCpuThreads: 2 } }), false],
    [proposal(16, { ...vector, nodes: [...vector.nodes, { ...vector.nodes[0], nodeId: 'new-source' }] }), false],
    [proposal(16), true],
  ]
  for (const [next, exhausted] of cases) {
    const { id, fence } = ready(store, vector)
    if (exhausted) store.db.prepare('UPDATE workflow_runs SET execution_ms=20000 WHERE run_id=?').run(id)
    const decision = monitor.review(id, fence, { proposal: next })
    assert.equal(decision.kind, 'approval_gate')
    assert.equal(decision.snapshot.run.revision, 2)
    assert.equal(decision.snapshot.run.state, 'awaiting_approval')
    assert.equal(decision.snapshot.run.approvedBy, null)
    assert.equal(decision.snapshot.run.error.code, exhausted ? 'BUDGET_EXCEEDED' : 'REVIEW_REQUIRED')
    assert.equal(decision.snapshot.revisionAudit[0].approvalPreserved, false)
    assert.throws(() => approve(store, id, vector, decision.snapshot.fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
    approve(store, id, next.workflow, decision.snapshot.fence)
    assert.equal(store.getRunSnapshot(id).run.state, 'ready')
  }
})

function remoteRefusal(code) {
  return error => error.code === 'gis-workflow/refused' && error.details.code === code
}

async function withWorkflowHost({ root, path }, operation) {
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  const ctx = new Context()
  const agent = { id: 'session', session: { id: 'session' }, whenIdle: async () => {} }
  const calls = []
  try {
    ctx.provide('agents', { get: () => agent })
    ctx.provide('gisAgentPlanning', { async executeWorkflowNode(_, request) {
      calls.push(request.nodeId)
      return result(request)
    } })
    await ctx.plugin(GisWorkflowDagHost, { databasePath: path })
    await operation(ctx.gisWorkflowDag, ctx.gisWorkflowDagTools, agent)
  } finally {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
    await ctx.fiber.dispose()
  }
  assert.deepEqual(calls, [])
}

test('propose_revision fails the approved run and cancels queued dispatch before rejecting an invalid proposal', async t => {
  const files = workspace(t)
  const store = open(t, files.path)
  await withWorkflowHost(files, async (host, tools, agent) => {
    const idle = Promise.withResolvers()
    agent.whenIdle = () => idle.promise
    for (const [workflow, code] of [
      [{ ...vector, budget: { ...budget, maxNodes: 1 } }, 'BUDGET_EXCEEDED'],
      [{ ...vector, nodes: [] }, 'INVALID_WORKFLOW'],
    ]) {
      const runId = store.createRun(vector, 'session')
      approve(store, runId, vector)
      const request = { runId, ...initial, workflow, rationale: 'Revise the buffer workflow' }
      const propose = () => tools.propose_revision(request, { agent })
      assert.equal((await propose()).readback.diagnostic.code, code)
      assert.equal(host.startRun('session', { runId, ...initial }).queued, true)
      const job = host.jobs.get('session')
      store.db.prepare("UPDATE workflow_runs SET graph_digest='mismatch' WHERE run_id=?").run(runId)
      const refusal = await propose()
      assert.equal(refusal.ok, false)
      assert.equal(refusal.readback.diagnostic.code, 'APPROVAL_DIGEST_MISMATCH')
      assert.equal(job.cancel.signal.aborted, true)
      await job.done
      assert.equal(host.getRunSnapshot('session', runId).queued, false)
      const { run, revisionAudit } = store.getRunSnapshot(runId)
      assert.equal(run.state, 'failed')
      assert.deepEqual(run.error, { kind: 'hard_fault', code: 'APPROVAL_DIGEST_MISMATCH' })
      assert.equal(run.approvalId, null)
      assert.equal(run.approvedBy, null)
      assert.equal(run.approvedAt, null)
      assert.equal(run.revision, 1)
      assert.deepEqual(revisionAudit, [])
    }
    idle.resolve()
  })
})

test('Host upgrades a stored version selector only with a pinned digest and fresh approval', async t => {
  const files = workspace(t)
  const store = open(t, files.path)
  const activation = selector => ({ nodeId: 'activate', kind: 'tool', toolName: 'gis.asset.activate',
    params: { packId: 'symbols', selector } })
  const workflow = { ...base, assetSnapshotDigest: 'a'.repeat(64), nodes: [base.nodes[0], activation('b'.repeat(64))] }
  const runId = store.createRun(workflow, 'session')
  approve(store, runId, workflow)
  const fence = store.acquireLease(runId, 'owner', initial)
  await store.startRun(runId, fence)
  // Restore an approved legacy row without admitting a version selector through the current compiler.
  const legacy = { ...workflow, nodes: [base.nodes[0], activation('1.0')] }
  store.db.prepare('UPDATE workflow_runs SET workflow_json=?,params_digest=? WHERE run_id=?')
    .run(JSON.stringify(legacy), computeParamsDigest(legacy), runId)
  store.db.prepare("UPDATE workflow_nodes SET node_fingerprint=? WHERE run_id=? AND node_id='activate'")
    .run('c'.repeat(64), runId)
  await withWorkflowHost(files, async host => {
    const invalid = { runId, ...fence, workflow: { ...legacy, revision: 2 } }
    assert.throws(() => host.validateDraft('session', invalid), remoteRefusal('PACK_DIGEST_REQUIRED'))
    await assert.rejects(host.saveRevision('session', invalid), remoteRefusal('PACK_DIGEST_REQUIRED'))
    assert.throws(() => store.updateWorkflowRevision(runId, legacy, fence), { code: 'PACK_DIGEST_REQUIRED' })
    assert.equal(store.getRunSnapshot(runId).run.revision, 1)
    const draft = { runId, ...fence, workflow: { ...workflow, revision: 2 } }
    const preview = host.validateDraft('session', draft)
    assert.deepEqual(preview.dirtyNodes.map(node => [node.nodeId, node.status]), [['activate', 'dirty'], ['list', 'clean']])
    const saved = await host.saveRevision('session', draft)
    assert.deepEqual(saved, { ...fence, expectedRevision: 2 })
    const { run, nodes } = store.getRunSnapshot(runId)
    assert.equal(run.revision, 2)
    assert.equal(run.state, 'awaiting_approval')
    assert.equal(run.approvalId, null)
    assert.equal(run.approvedBy, null)
    assert.equal(run.approvedAt, null)
    assert.equal(run.paramsDigest, preview.paramsDigest)
    assert.equal(nodes.find(node => node.nodeId === 'activate').state, 'dirty')
    assert.equal(nodes.find(node => node.nodeId === 'list').state, 'completed')
    assert.throws(() => store.approveRun(runId, { ...saved, ...computeApprovalDigests(workflow),
      paramsDigest: computeParamsDigest(legacy), approvedBy: 'reviewer' }), { code: 'APPROVAL_DIGEST_MISMATCH' })
    approve(store, runId, draft.workflow, saved)
  })
})

test('Host refuses resume while a UUID-only or live PID lease owns a publication intent', async t => {
  const files = workspace(t)
  await withWorkflowHost(files, async host => {
    for (const ownerId of [randomUUID(), `host:${process.pid}:${randomUUID()}`, host.owner]) {
      const stagedPath = join(files.root, randomUUID())
      const targetPath = join(files.root, randomUUID())
      writeFileSync(stagedPath, 'bytes')
      const owner = open(t, files.path, async (_, request) => {
        const intent = owner.recordPublicationIntent(runId, { ...fence, nodeId: request.nodeId, stagedPath, targetPath })
        const snapshot = host.getRunSnapshot('session', runId)
        assert.equal(snapshot.run.state, 'running')
        assert.equal(snapshot.artifacts[0].publicationState, 'intent_recorded')
        assert.throws(() => host.controlRun('session', { runId, ...fence, action: 'resume' }), remoteRefusal('INVALID_STATE'))
        assert.equal(host.jobs.has('session'), false)
        assert.deepEqual(host.getRunSnapshot('session', runId), snapshot)
        owner.confirmPublication(runId, fence, intent)
        return result(request)
      })
      const runId = owner.createRun(base, 'session')
      approve(owner, runId, base)
      const fence = owner.acquireLease(runId, ownerId, initial)
      const finished = await owner.startRun(runId, fence)
      assert.deepEqual(finished.fence, fence)
      assert.equal(finished.run.state, 'completed')
      assert.equal(finished.nodes[0].attempt, 1)
    }
  })
})

for (const [toolName, idempotent] of [['gis.asset.list', true], ['gis.asset.install', false]]) {
  test('Host resume reconciles a crashed sandbox publication for ' + toolName, async t => {
    const { root, path } = workspace(t)
    const owner = open(t, path)
    const workflow = { ...base, nodes: [{ ...base.nodes[0], toolName }] }
    const id = owner.createRun(workflow, 'session')
    approve(owner, id, workflow)
    const child = `
      import { randomUUID } from 'node:crypto'
      import { GisWorkflowRunner } from '../src/workflow-runner.ts'
      import { publishArtifacts, withWorkflowSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
      const [path, root, id, fence] = process.argv.slice(1)
      const producer = new GisWorkflowRunner(path, {}, async (_, request, signal) => {
        await withWorkflowSandbox({ ...request, budget: request.compiled.workflow.budget, signal }, () =>
          publishArtifacts(root, 'bundle', { one: 'a', 'nested/two': 'b' }, signal, () => {}))
      })
      producer.confirmPublication = () => process.kill(process.pid, 'SIGKILL')
      const leased = producer.acquireLease(id, 'host:' + process.pid + ':' + randomUUID(), JSON.parse(fence))
      await producer.startRun(id, leased)
    `
    await assert.rejects(promisify(execFile)(process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '-e', child, path, root, id, JSON.stringify(initial)],
      { cwd: import.meta.dirname, env: { ...process.env, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite') }, timeout: 15000 }),
    { signal: 'SIGKILL' })
    const { run, fence } = owner.getRunSnapshot(id)
    assert.equal(run.state, 'running')
    assert.throws(() => process.kill(Number(run.ownerId.split(':')[1]), 0), { code: 'ESRCH' })
    assert.deepEqual(owner.getRunSnapshot(id).artifacts.map(a => a.publicationState), ['intent_recorded', 'intent_recorded'])
    assert.equal(readFileSync(join(root, 'bundle/nested/two'), 'utf8'), 'b')
    const previous = process.env.GIS_RESOURCE_BROKER_DB
    process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
    const ctx = new Context()
    const agent = { whenIdle: async () => {} }
    const calls = []
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    try {
      ctx.provide('agents', { get: () => agent })
      ctx.provide('gisAgentPlanning', { async executeWorkflowNode(_, request) {
        calls.push(request.nodeId)
        entered.resolve()
        await release.promise
        return result(request)
      } })
      await ctx.plugin(GisWorkflowDagHost, { databasePath: path })
      const host = ctx.gisWorkflowDag
      const resume = counters => host.controlRun('session', { runId: id, ...counters, action: 'resume' })
      const snapshot = () => host.getRunSnapshot('session', id)
      assert.throws(() => resume(initial), remoteRefusal('STALE_REVISION_OR_LEASE'))
      assert.deepEqual(resume(fence), { queued: true })
      const { done } = host.jobs.get('session')
      assert.throws(() => resume(fence), remoteRefusal('INVALID_STATE'))
      if (idempotent) {
        await Promise.race([entered.promise, done])
        const running = snapshot()
        assert.equal(running.run.state, 'running')
        assert.throws(() => resume(running.fence), remoteRefusal('INVALID_STATE'))
        assert.throws(() => owner.acquireLease(id, 'peer', running.fence, { requireIdle: true }), { code: 'INVALID_STATE' })
        release.resolve()
      }
      await done
      const recovered = snapshot()
      assert.equal(recovered.run.leaseGeneration, fence.expectedLeaseGeneration + 1)
      assert.equal(owner.getRunSnapshot(id).run.publicationIntent, null)
      assert.deepEqual(recovered.artifacts.map(a => a.publicationState), ['published', 'published'])
      assert.deepEqual(recovered.artifacts.map(a => a.artifactPath).sort(), ['bundle/nested/two', 'bundle/one'])
      assert.deepEqual(calls, idempotent ? ['list'] : [])
      assert.equal(recovered.nodes[0].verified, idempotent)
      assert.equal(recovered.nodes[0].state, idempotent ? 'completed' : 'failed')
      assert.equal(recovered.run.state, idempotent ? 'completed' : 'failed')
      if (!idempotent) assert.equal(recovered.run.error.code, 'UNVERIFIED_RESULT')
      assert.equal(owner.listStepReceipts(id).length, idempotent ? 1 : 0)
      if (idempotent) {
        const retried = owner.getStepReceipt(id, 'list')
        assert.equal(retried.attempt, 2)
        assert.deepEqual(retried.outputArtifacts, [])
      }
    } finally {
      release.resolve()
      if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previous
      await ctx.fiber.dispose()
    }
  })
}

test('resume reconciles a pending file before dispatch', async t => {
  const { root, path } = workspace(t)
  const store = open(t, path)
  const { id, fence } = ready(store)
  const stagedPath = join(root, 'pending')
  const targetPath = join(root, 'resumed')
  writeFileSync(stagedPath, 'bytes')
  store.recordPublicationIntent(id, { ...fence, nodeId: 'list', stagedPath, targetPath })
  const resumed = await store.resumeRun(id, fence)
  assert.equal(resumed.artifacts[0].publicationState, 'published')
  assert.equal(readFileSync(targetPath, 'utf8'), 'bytes')
})

// Reproduce the released sample table, including the positional autoindex that ALTER TABLE cannot drop.
function legacySamples(db, version) {
  db.exec(`
    PRAGMA foreign_keys=OFF;
    CREATE TABLE old_samples (
      sample_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL, sample_index INTEGER NOT NULL,
      item_key TEXT NOT NULL, state TEXT NOT NULL, params_json TEXT NOT NULL,
      verified_facts_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, started_at INTEGER, finished_at INTEGER,
      outputs_json TEXT NOT NULL DEFAULT '{}', UNIQUE(run_id,node_id,sample_index),
      FOREIGN KEY(run_id,node_id) REFERENCES workflow_nodes ON DELETE CASCADE
    ) STRICT;
    ALTER TABLE old_samples ADD COLUMN receipt_digest TEXT;
    INSERT INTO old_samples SELECT sample_id,run_id,node_id,sample_index,item_key,state,params_json,verified_facts_json,
      error_json,started_at,finished_at,outputs_json,receipt_digest FROM workflow_samples ORDER BY rowid;
    DROP TABLE workflow_samples;
    ALTER TABLE old_samples RENAME TO workflow_samples;
    PRAGMA user_version=${version};
    PRAGMA foreign_keys=ON;
  `)
  if (version === 2) {
    db.exec(`DROP TABLE workflow_step_receipts;
      ALTER TABLE workflow_samples DROP COLUMN receipt_digest;
      ALTER TABLE workflow_nodes DROP COLUMN receipt_digest;`)
  } else {
    db.exec('CREATE INDEX workflow_sample_items ON workflow_samples(run_id,node_id,item_key)')
  }
}

for (const version of [2, 3]) {
  test(`v${version} fan-out upgrade preserves sample artifacts, order and available receipts across reopen`, async t => {
    const { path } = workspace(t)
    const runner = new GisWorkflowRunner(path, {}, async (_, request) => ({
      ...result(request), artifacts: [{ path: request.bindings.input, sha256: 'b'.repeat(64) }],
    }))
    const { id, fence } = ready(runner, fan)
    const before = await runner.startRun(id, fence)
    const bundle = runner.exportRunReceipts(id)
    assert.equal(before.artifacts.length, 3)
    for (const sample of before.samples) {
      assert.equal(sample.inputDigest, runner.getStepReceipt(id, sample.nodeId, sample.itemKey).inputDigest)
    }
    legacySamples(runner.db, version)
    runner.close()
    const upgraded = open(t, path)
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 4)
    assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(), [])
    const after = upgraded.getRunSnapshot(id)
    assert.deepEqual(after.samples, before.samples.map(row => ({ ...row, inputDigest: version === 2 ? null : row.inputDigest })))
    assert.deepEqual(after.artifacts, before.artifacts)
    const peer = open(t, path)
    if (version === 3) assert.deepEqual(peer.exportRunReceipts(id), bundle)
    else assert.equal(peer.verifyRunReceiptChain(id), false)
    upgraded.db.prepare('DELETE FROM workflow_samples WHERE sample_id=?').run(after.artifacts[0].sampleId)
    assert.equal(peer.getRunSnapshot(id).artifacts.length, 2)
  })
}

test('sample keys are unique within a run and node while positions may repeat', t => {
  const store = open(t, workspace(t).path)
  const id = store.createRun(fan)
  const add = store.db.prepare(`INSERT INTO workflow_samples
    (sample_id,run_id,node_id,sample_index,item_key,input_digest,state,params_json) VALUES(?,?,?,?,?,?,'pending','{}')`)
  const key = '{"region":"A","year":2025}'
  const digest = 'a'.repeat(64)
  add.run('first', id, 'each', 0, key, digest)
  add.run('second', id, 'each', 0, '{"region":"B","year":2025}', digest)
  add.run('third', id, 'inspect', 0, key, digest)
  add.run('fourth', store.createRun(fan), 'each', 0, key, digest)
  for (const input of [digest, 'b'.repeat(64), null]) {
    assert.throws(() => add.run('duplicate', id, 'each', 1, key, input), /UNIQUE constraint failed/u)
  }
  const lookup = store.db.prepare('SELECT sample_id FROM workflow_samples WHERE run_id=? AND node_id=? AND item_key=? AND input_digest=?')
  assert.equal(lookup.get(id, 'each', key, digest).sample_id, 'first')
  assert.equal(lookup.get(id, 'each', key, 'b'.repeat(64)), undefined)
  assert.deepEqual(store.db.prepare("PRAGMA index_info('workflow_sample_inputs')").all().map(c => c.name),
    ['run_id', 'node_id', 'item_key', 'input_digest'])
})

test('conflicting legacy keys abort the migration without deleting rows or advancing the version', t => {
  const { path } = workspace(t)
  const store = new GisWorkflowStore(path)
  const id = store.createRun(fan)
  legacySamples(store.db, 3)
  const add = store.db.prepare(`INSERT INTO workflow_samples
    (sample_id,run_id,node_id,sample_index,item_key,state,params_json) VALUES(?,?,'each',?,'same','pending','{}')`)
  add.run('first', id, 0)
  add.run('second', id, 1)
  store.close()
  assert.throws(() => new GisWorkflowStore(path), /UNIQUE constraint failed/u)
  const original = new DatabaseSync(path)
  try {
    assert.equal(original.prepare('PRAGMA user_version').get().user_version, 3)
    assert.equal(original.prepare('SELECT count(*) AS n FROM workflow_samples').get().n, 2)
  } finally { original.close() }
})
