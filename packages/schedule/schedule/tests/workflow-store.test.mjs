/** Content-aware review, fenced execution and detached receipt export. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { compileGisWorkflowV2, WorkflowExecutionError } from '@deepseek-ai/dsh-gis-agent-planning'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { externalIdentity } from '../../../gis/delivery-export/src/research-source.ts'
import { workflowFanOutProgress } from '../src/workflow-batch-summary.ts'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { GisWorkflowStore } from '../src/workflow-store.ts'
import { claimReceipt, persistReceipt, verifyStepReceipt } from '../src/workflow-receipts.ts'

const sha = data => createHash('sha256').update(data).digest('hex')
const workflow = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'measure', name: 'Review', revision: 1, assetSnapshotDigest: 'none',
  budget: { maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxNodes: 5, maxFanOutItems: 2 },
  nodes: [
    { nodeId: 'source', kind: 'input', declaredCrs: 'EPSG:3857', declaredUnit: 'meter', params: {
      dataType: 'raster[]', batch: { keyFields: ['id'], sources: { scenes: {
        columns: { id: 'integer', file: 'path' }, inputs: { input: 'file' },
        rows: [{ id: 1, file: 'data.tif' }, { id: 2, file: 'cube.zarr' }],
      } } },
    } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'raster' } },
    { nodeId: 'inspect', kind: 'tool', toolName: 'raster.inspect', params: {} },
  ],
  edges: ['source', 'each'].map((fromNodeId, i) => ({
    edgeId: fromNodeId, fromNodeId, fromPort: 'output', toNodeId: i ? 'inspect' : 'each', toPort: 'input',
  })),
}

function setup(t, onCall, batchPolicy = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-store-'))
  const workspaceRoot = join(root, 'workspace')
  const path = join(root, 'ledger.sqlite')
  mkdirSync(join(workspaceRoot, 'cube.zarr'), { recursive: true })
  writeFileSync(join(workspaceRoot, 'data.tif'), 'first')
  writeFileSync(join(workspaceRoot, 'cube.zarr', '0'), 'cube')
  const calls = []
  const peer = new DatabaseSync(path)
  const authorize = async () => {
    assert.equal(runner.db.isTransaction, false)
    peer.exec('BEGIN IMMEDIATE; ROLLBACK')
    return true
  }
  const runner = new GisWorkflowRunner(path, { session: { header: { cwd: workspaceRoot } } }, (_, request) => {
    const file = request.batch.expectedInputs[request.bindings.input]
    calls.push(file)
    onCall?.(calls.length, workspaceRoot)
    if (file.members) request.onInputSnapshot(file.path + '/0', file.members['0'].sha256, 4)
    else request.onInputSnapshot(file.path, file.sha256, file.sizeBytes)
    return { nodeFingerprint: request.compiled.nodePlans.at(-1).nodeFingerprint, callId: 'inspect',
      verified: true, verifiedFacts: [], artifacts: [], value: { result: file.sha256 } }
  }, undefined, { ...batchPolicy, content: { authorize } })
  t.after(() => {
    if (runner.db.isOpen) runner.close()
    peer.close()
    rmSync(root, { recursive: true, force: true })
  })
  const prepare = (input = workflow) => runner.prepareWorkflow(input, { workspaceRoot, authorize })
  return { workspaceRoot, path, runner, peer, calls, prepare }
}

function approve(runner, id) {
  const { run, fence } = runner.getRunSnapshot(id)
  runner.approveRun(id, { ...run, ...fence, approvedBy: 'operator' })
  return runner.acquireLease(id, 'host', fence)
}

test('review and reuse stream outside the writer lock, and same-size replacement changes only the affected sample', async t => {
  const { runner, workspaceRoot, prepare, calls } = setup(t)
  assert.throws(() => runner.createRun(workflow), { code: 'APPROVAL_DIGEST_MISMATCH' })
  const first = await prepare()
  const id = runner.createRun(first.workflow, 'owner')
  const fence = approve(runner, id)
  await runner.startRun(id, fence)
  assert.equal(calls[0].sha256, sha('first'))
  assert.equal(calls[1].members['0'].sha256, sha('cube'))
  writeFileSync(join(workspaceRoot, 'data.tif'), 'other')
  const second = await prepare(runner.getRunSnapshot(id).run.workflow)
  assert.notEqual(first.approvalDigests.paramsDigest, second.approvalDigests.paramsDigest)
  runner.updateWorkflowRevision(id, second.workflow, { ...fence, preserveApprovalIfSafe: true })
  assert.equal(runner.getRunSnapshot(id).run.approvalId, null)
  await runner.startRun(id, approve(runner, id))
  assert.deepEqual(calls.map(file => file.path), ['data.tif', 'cube.zarr', 'data.tif'])
  assert.equal(calls[2].sha256, sha('other'))
  assert.deepEqual(runner.exportBatchSummary(id).rows.map(row => row.status), ['completed', 'reused'])
  assert.ok(runner.verifyRunReceiptChain(id))
  const summary = runner.getRunSummary('owner', id)
  assert.deepEqual(summary.nodes.find(node => node.nodeId === 'inspect').fanOutProgress,
    workflowFanOutProgress(runner.getRunSnapshot(id)).get('inspect'))
  assert.equal(summary.nodes.find(node => node.nodeId === 'inspect').fanOutProgress.reused, 1)
  const page = runner.listNodeEvidence('owner', id, 'inspect')
  assert.deepEqual(page.items.map(item => item.revision), [2, 1])
  assert.deepEqual(page.items.map(item => item.receiptDigest),
    page.items.map(item => runner.getStepReceipt(id, 'inspect', item.itemKey).receiptDigest))
})

test('member drift after approval blocks reuse even on single-node dispatch', async t => {
  const { runner, workspaceRoot, prepare, calls } = setup(t)
  const id = runner.createRun((await prepare()).workflow)
  const fence = approve(runner, id)
  await runner.startRun(id, fence)
  const next = runner.updateWorkflowRevision(id, (await prepare()).workflow, { ...fence, preserveApprovalIfSafe: true })
  writeFileSync(join(workspaceRoot, 'cube.zarr', '0'), 'edit')
  await assert.rejects(runner.runSingleNode(id, 'inspect', next), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.equal(calls.length, 2)
  assert.equal(runner.getRunSnapshot(id).run.approvalId, null)
})

test('historical inspection, receipt projection and external data identities survive removal of the workspace', async t => {
  const { runner, workspaceRoot, path, prepare } = setup(t)
  const id = runner.createRun((await prepare()).workflow)
  await runner.startRun(id, approve(runner, id))
  const before = runner.exportRunReceipts(id)
  runner.close()
  rmSync(workspaceRoot, { recursive: true })
  const store = new GisWorkflowStore(path)
  t.after(() => store.close())
  assert.equal(store.getRunSnapshot(id).run.state, 'completed')
  assert.equal(store.exportBatchSummary(id).rows.length, 2)
  assert.equal(store.verifyRunReceiptChain(id), true)
  const bundle = store.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), before)
  const inputs = bundle.receipts.flatMap(step => step.metadata.inputFiles ?? [])
  assert.deepEqual(inputs.map(file => file.path), ['cube.zarr', 'data.tif'])
  assert.equal(inputs[0].sha256, sha(JSON.stringify([['0', 4, sha('cube')]])))
  for (const { path, ...evidence } of inputs) {
    assert.deepEqual(await externalIdentity(workspaceRoot, { path, ...evidence }, () => assert.fail('disk read')), evidence)
  }
})

test('an earlier tool changing the next sample invalidates its pending reuse', async t => {
  const { runner, prepare, workspaceRoot, calls } = setup(t, (number, root) => {
    if (number === 3) writeFileSync(join(root, 'cube.zarr', '0'), 'edit')
  })
  const id = runner.createRun((await prepare()).workflow)
  const fence = approve(runner, id)
  await runner.startRun(id, fence)
  writeFileSync(join(workspaceRoot, 'data.tif'), 'other')
  runner.updateWorkflowRevision(id, (await prepare()).workflow, fence)
  await assert.rejects(runner.startRun(id, approve(runner, id)), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.equal(calls.length, 3)
  assert.equal(runner.getRunSnapshot(id).run.approvalId, null)
})

test('a cancelled or forged manifest cannot enter the ledger', async t => {
  const { runner, prepare, workspaceRoot } = setup(t)
  const { workflow: measured } = await prepare()
  const forged = structuredClone(measured)
  forged.nodes[0].params.batch.content[0].sha256 = '0'.repeat(64)
  assert.throws(() => runner.createRun(forged), { code: 'APPROVAL_DIGEST_MISMATCH' })
  const controller = new AbortController()
  await assert.rejects(runner.prepareWorkflow(forged, {
    workspaceRoot, signal: controller.signal, authorize: async () => { controller.abort(); return true },
  }), { name: 'AbortError' })
  assert.equal(runner.db.prepare('SELECT count(*) AS total FROM workflow_runs').get().total, 0)
})

const positional = {
  ...workflow,
  nodes: [
    { nodeId: 'source', kind: 'input', params: { dataType: 'string[]', items: ['a', 'b'] } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'string' } },
  ],
  edges: workflow.edges.slice(0, 1),
}

const deployment = { packRevision: 'a'.repeat(64), bundleVersion: '15.0.0', releaseDigest: 'b'.repeat(64) }
const deploymentRefusal = { code: 'APPROVAL_DIGEST_MISMATCH', message: 'APPROVAL_DIGEST_MISMATCH' }

test('approval records the exact deployment in the v4 row and retains it for a safe revision', t => {
  const { path, peer } = setup(t)
  const store = new GisWorkflowStore(path, undefined, () => {
    assert.equal(store.db.isTransaction, true)
    return deployment
  })
  t.after(() => store.close())
  const id = store.createRun(positional)
  const { run, fence } = store.getRunSnapshot(id)
  const digest = sha(JSON.stringify(deployment))
  const approvalId = store.approveRun(id, { ...run, ...fence, approvedBy: 'reviewer', expectedDeploymentDigest: digest })
  const row = peer.prepare('SELECT approval_id,approved_by,approved_at FROM workflow_runs WHERE run_id=?').get(id)
  assert.match(approvalId, new RegExp(`^deployment-v1:${digest}:[0-9a-f-]{36}$`, 'u'))
  assert.equal(row.approval_id, approvalId)
  assert.equal(row.approved_by, 'reviewer')
  assert.ok(row.approved_at > 0)
  assert.equal(peer.prepare('PRAGMA user_version').get().user_version, 4)

  const lease = store.acquireLease(id, 'owner', fence)
  const next = store.updateWorkflowRevision(id, positional, { ...lease, preserveApprovalIfSafe: true })
  const updated = store.getRunSnapshot(id)
  assert.equal(updated.fence.expectedRevision, 2)
  assert.equal(updated.run.approvalId, approvalId)
  assert.equal(updated.run.approvedAt, row.approved_at)
  assert.equal(updated.run.state, 'ready')
  assert.deepEqual(store.acquireLease(id, 'successor', next), { ...next, expectedLeaseGeneration: 2 })
})

for (const [field, value] of [
  ['packRevision', 'c'.repeat(64)],
  ['bundleVersion', '15.0.1'],
  ['releaseDigest', 'd'.repeat(64)],
  ['legacy', 'ca64d700-a610-4617-89da-e850d184e1a3'],
]) {
  test(`${field} cannot authorize recording, lease recovery, execution or revision inheritance`, async t => {
    const { path, peer } = setup(t)
    let active = deployment
    const runner = new GisWorkflowRunner(path, {}, () => assert.fail('Unexpected dispatch'), undefined, undefined, () => active)
    t.after(() => runner.close())
    const pending = runner.createRun(positional)
    const id = runner.createRun(positional)
    const monitored = runner.createRun(positional)
    const { run, fence } = runner.getRunSnapshot(pending)
    const reviewed = { ...run, ...fence, approvedBy: 'reviewer', expectedDeploymentDigest: runner.deploymentApprovalDigest() }
    const leased = approve(runner, id)
    const monitorFence = approve(runner, monitored)
    if (field === 'legacy') {
      for (const runId of [pending, id, monitored]) {
        peer.prepare('UPDATE workflow_runs SET approval_id=? WHERE run_id=?').run(value, runId)
      }
    } else {
      active = { ...active, [field]: value }
    }

    const before = runner.getRunSnapshot(id)
    const pendingBefore = runner.getRunSnapshot(pending)
    assert.throws(() => runner.approveRun(pending, reviewed), deploymentRefusal)
    assert.deepEqual(runner.getRunSnapshot(pending), pendingBefore)
    assert.throws(() => runner.approveRun(id, { ...before.run, ...leased, approvedBy: 'reviewer' }), deploymentRefusal)
    assert.throws(() => runner.acquireLease(id, 'successor', leased), deploymentRefusal)
    await assert.rejects(runner.startRun(id, leased), deploymentRefusal)
    await assert.rejects(runner.resumeRun(id, leased), deploymentRefusal)
    await assert.rejects(runner.runSingleNode(id, 'source', leased), deploymentRefusal)
    assert.deepEqual(runner.getRunSnapshot(id), before)

    assert.throws(() => runner.updateWorkflowRevision(monitored, positional, {
      ...monitorFence, preserveApprovalIfSafe: true, monitor: { rationale: 'Same plan', maxProposals: 1 },
    }), deploymentRefusal)
    const stopped = runner.getRunSnapshot(monitored)
    assert.deepEqual(stopped.fence, monitorFence)
    assert.deepEqual(stopped.run.error, { kind: 'hard_fault', code: deploymentRefusal.code })
    assert.deepEqual(stopped.revisionAudit, [])

    const next = runner.updateWorkflowRevision(id, positional, { ...leased, preserveApprovalIfSafe: true })
    const revised = runner.getRunSnapshot(id).run
    assert.equal(revised.state, 'awaiting_approval')
    assert.equal(revised.approvalId, null)
    assert.equal(revised.approvedBy, null)
    assert.equal(revised.approvedAt, null)
    runner.approveRun(id, { ...revised, ...next, approvedBy: 'reviewer' })
    assert.equal((await runner.resumeRun(id, runner.acquireLease(id, 'successor', next))).run.state, 'completed')
  })
}

test('a managed ledger with no deployment identity refuses approval', t => {
  const { path } = setup(t)
  const store = new GisWorkflowStore(path, undefined, () => undefined)
  t.after(() => store.close())
  const id = store.createRun(positional)
  const before = store.getRunSnapshot(id)
  assert.throws(() => store.approveRun(id, { ...before.run, ...before.fence, approvedBy: 'reviewer' }), deploymentRefusal)
  assert.deepEqual(store.getRunSnapshot(id), before)
})

async function approvalHost(t, entry) {
  const { path, peer } = setup(t)
  const ctx = new Context()
  const agent = { id: 'owner', session: { id: 'owner' } }
  const config = { ...deployment }
  ctx.provide('loader', {
    entries: () => [{ options: { id: 'gis-context-bridge' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: config } }],
  })
  ctx.provide('agents', { get: () => agent })
  ctx.provide('gisAgentPlanning', { executeWorkflowNode() { assert.fail('Unexpected dispatch') } })
  ctx.provide('approval', {
    async request() {
      config.packRevision = 'f'.repeat(64)
      return 'allowed-once'
    },
  })
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = path + '.broker'
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
  })
  const cli = process.argv[1]
  try {
    process.argv[1] = entry(dirname(path))
    await ctx.plugin(GisWorkflowDagHost, { databasePath: path })
  } finally {
    process.argv[1] = cli
  }
  const host = ctx.gisWorkflowDag
  const { run, fence } = await host.createRun('owner', { workflow: positional })
  const { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
  const input = { runId, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, ...fence }
  return { ctx, config, agent, peer, host, runId, fence, input }
}

test('source CLI approvals bind deterministically to this checkout and the active GIS profile', async t => {
  const entry = () => join(import.meta.dirname, '../../../../apps/cli/src/bin.ts')
  const bindings = []
  for (let i = 0; i < 2; i++) {
    await t.test('source launch ' + i, async child => {
      const { host, peer, runId, input, config, fence } = await approvalHost(child, entry)
      assert.equal(host.approveRun('owner', input).run.state, 'ready')
      const id = peer.prepare('SELECT approval_id FROM workflow_runs WHERE run_id=?').get(runId).approval_id
      assert.match(id, /^deployment-v1:[0-9a-f]{64}:/u)
      bindings.push(id.split(':')[1])
      config.packRevision = 'c'.repeat(64)
      assert.throws(() => host.startRun('owner', { runId, ...fence }), error => error.details.code === deploymentRefusal.code)
    })
  }
  assert.equal(bindings[0], bindings[1])
  const { host, input } = await approvalHost(t, root => join(root, 'apps/cli/src/bin.ts'))
  assert.throws(() => host.approveRun('owner', input), error => error.details.code === deploymentRefusal.code)
})

test('Host approval checks the deployment reviewed by the operator and queues only current approvals', async t => {
  const manifest = '{"format":"gis-release-manifest.v2"}\n'
  const releaseDigest = sha(manifest)
  const { ctx, config, agent, peer, host, runId, fence, input } = await approvalHost(t, root => {
    const release = join(root, releaseDigest)
    mkdirSync(release)
    writeFileSync(join(release, 'gis-release-manifest.v2.json'), manifest)
    return join(release, 'runtime', 'apps', 'cli', 'lib', 'bin.js')
  })
  const result = await ctx.gisWorkflowDagTools.approve(input, {
    agent, callId: 'approval', name: 'gis.workflow.approve', signal: new AbortController().signal,
  })
  assert.equal(result.ok, false)
  assert.equal(result.readback.diagnostic.code, deploymentRefusal.code)
  assert.equal(peer.prepare('SELECT approval_id FROM workflow_runs WHERE run_id=?').get(runId).approval_id, null)

  assert.equal(host.approveRun('owner', input).run.state, 'ready')
  const bindingDigest = sha(JSON.stringify({ ...config, releaseDigest }))
  assert.ok(peer.prepare('SELECT approval_id FROM workflow_runs WHERE run_id=?').get(runId).approval_id
    .startsWith(`deployment-v1:${bindingDigest}:`))
  config.bundleVersion = '15.0.1'
  const remoteRefusal = error => error.code === 'gis-workflow/refused' && error.details.code === deploymentRefusal.code
  assert.throws(() => host.startRun('owner', { runId, ...fence }), remoteRefusal)
  assert.throws(() => host.controlRun('owner', { runId, ...fence, action: 'resume' }), remoteRefusal)
  assert.throws(() => host.runSingleNode('owner', { runId, ...fence, nodeId: 'source' }), remoteRefusal)
  const fresh = await host.saveRevision('owner', { runId, ...fence, workflow: positional })
  assert.equal(host.approveRun('owner', { ...input, ...fresh }).run.state, 'ready')
})

test('read projections require the owning Session and leave an existing version 4 schema intact', async t => {
  const { runner, peer, path } = setup(t)
  const schema = () => peer.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all()
  const original = schema()
  assert.equal(peer.prepare('PRAGMA user_version').get().user_version, 4)
  const id = runner.createRun(positional, 'owner')
  const unowned = runner.createRun(positional)
  const { run, fence } = runner.getRunSnapshot(id)
  assert.deepEqual(runner.getRunSummary('owner', id).fence, fence)
  assert.equal(runner.getRunSummary('owner', id).state, run.state)
  for (const [sessionId, runId] of [['other', id], ['owner', 'missing'], ['owner', unowned]]) {
    assert.throws(() => runner.getRunSummary(sessionId, runId), { code: 'RUN_NOT_FOUND' })
    assert.throws(() => runner.listNodeEvidence(sessionId, runId, 'missing', { limit: 0 }), { code: 'RUN_NOT_FOUND' })
    assert.equal(runner.db.isTransaction, false)
  }
  assert.throws(() => runner.listNodeEvidence('owner', id, 'missing'), { code: 'NODE_NOT_READY' })
  for (const page of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 0.5 }]) {
    assert.throws(() => runner.listNodeEvidence('owner', id, 'each', page), { name: 'ZodError' })
  }
  assert.deepEqual(runner.listNodeEvidence('owner', id, 'each').items, [])
  runner.close()
  const reopened = new GisWorkflowStore(path)
  t.after(() => reopened.close())
  assert.equal(peer.prepare('PRAGMA user_version').get().user_version, 4)
  assert.deepEqual(schema(), original)
  assert.equal(reopened.getRunSummary('owner', id).state, 'awaiting_approval')
})

test('summary counts unclaimed positional work as pending before cancellation and aborted after it', async t => {
  const { runner } = setup(t)
  const id = runner.createRun(positional, 'owner')
  const progress = () => {
    const summary = runner.getRunSummary('owner', id)
    const counts = summary.nodes.find(node => node.nodeId === 'each').fanOutProgress
    assert.deepEqual(counts, workflowFanOutProgress(runner.getRunSnapshot(id)).get('each'))
    return counts
  }
  assert.deepEqual(progress(), { total: 2, completed: 0, succeeded: 0, reused: 0, skipped: 0, failed: 0, aborted: 0, running: 0, pending: 2 })
  const fence = approve(runner, id)
  await runner.runSingleNode(id, 'source', fence)
  assert.equal(progress().pending, 2)
  runner.cancelRun(id, fence)
  assert.equal(progress().aborted, 2)
  assert.equal(progress().pending, 0)
})

test('summary preserves keyed business skips and distinguishes them from successful checkpoints', async t => {
  const { runner, prepare } = setup(t, number => {
    if (number === 1) throw new WorkflowExecutionError('TOOL_FAILED', {
      cause: { message: 'private diagnostic', info: { code: 'BUSINESS_NO_VALID_PIXELS', name: 'HarnessError' } },
    })
  }, { skipBusinessErrors: ['BUSINESS_NO_VALID_PIXELS'] })
  const id = runner.createRun((await prepare()).workflow, 'owner')
  await runner.startRun(id, approve(runner, id))
  const node = runner.getRunSummary('owner', id).nodes.find(node => node.nodeId === 'inspect')
  assert.deepEqual(node.fanOutProgress, { total: 2, completed: 1, succeeded: 1, reused: 0, skipped: 1, failed: 0, aborted: 0, running: 0, pending: 0 })
  assert.equal(runner.listNodeEvidence('owner', id, 'inspect').items.length, 1)
})

test('summary version changes when the same sequence is republished and then completed', t => {
  const { runner } = setup(t)
  const id = runner.createRun(positional, 'owner')
  const fence = approve(runner, id)
  const run = runner.getRunSnapshot(id).run
  const plan = compileGisWorkflowV2(positional).nodePlans[0]
  const summary = () => runner.getRunSummary('owner', id)
  const versions = [summary().version]
  const claim = runner.write(id, fence, () => {
    const receipt = claimReceipt(runner.db, plan, { ...run, bindings: {}, itemKey: '', attempt: 1 }, [])
    persistReceipt(runner.db, receipt, [])
    return receipt
  })
  const ledger = () => runner.db.prepare('SELECT execution_seq,step_status,receipt_digest FROM workflow_step_receipts').get()
  const published = ledger()
  versions.push(summary().version)
  const files = [{ path: 'published.txt', sha256: sha('data'), sizeBytes: 4, publicationState: 'published' }]
  runner.write(id, fence, () => persistReceipt(runner.db, claim, files))
  const republished = ledger()
  assert.equal(republished.step_status, published.step_status)
  assert.notEqual(republished.receipt_digest, published.receipt_digest)
  versions.push(summary().version)

  runner.write(id, fence, () => persistReceipt(runner.db, claim, files, { ports: { output: ['a', 'b'] } }))
  const completed = ledger()
  assert.equal(completed.execution_seq, republished.execution_seq)
  assert.equal(completed.execution_seq, published.execution_seq)
  assert.equal(published.step_status, 'published')
  assert.equal(completed.step_status, 'completed')
  assert.equal(summary().state, run.state)
  versions.push(summary().version)
  assert.equal(new Set(versions).size, versions.length)
  assert.equal(summary().version, versions.at(-1))
  assert.deepEqual(runner.listNodeEvidence('owner', id, 'source').items, [])
})

test('evidence pages share a snapshot version and authorization, version and rows use one read transaction', async t => {
  const { runner, peer } = setup(t)
  const id = runner.createRun(positional, 'owner')
  await runner.startRun(id, approve(runner, id))
  const first = runner.listNodeEvidence('owner', id, 'each', { limit: 1 })
  const second = runner.listNodeEvidence('owner', id, 'each', { offset: first.nextOffset, limit: 1 })
  assert.equal(first.nextOffset, 1)
  assert.equal(second.nextOffset, null)
  assert.equal(second.version, first.version)
  assert.deepEqual([first.items[0].itemKey, second.items[0].itemKey], ['0', '1'])
  const source = runner.listNodeEvidence('owner', id, 'source').items[0]
  assert.deepEqual(source.outputPorts, ['output'])
  assert.equal(source.outputsDigest, runner.getStepReceipt(id, 'source').metadata.outputsDigest)
  assert.deepEqual(runner.listNodeEvidence('owner', id, 'each', { offset: 2 }).items, [])

  const prepare = runner.db.prepare
  const exec = runner.db.exec
  const transactions = []
  let committed = false
  runner.db.exec = function (sql) {
    transactions.push(sql)
    return exec.call(this, sql)
  }
  runner.db.prepare = function (sql) {
    if (sql.includes('WHERE run_id=? AND session_id=?')) assert.equal(this.isTransaction, true)
    if (sql.includes('FROM page c')) {
      assert.equal(this.isTransaction, true)
      peer.prepare("UPDATE workflow_samples SET state='pending_reuse' WHERE run_id=? AND node_id='each' AND item_key='1'").run(id)
      committed = true
    }
    return prepare.call(this, sql)
  }
  try {
    assert.deepEqual(runner.listNodeEvidence('owner', id, 'each', { offset: 1, limit: 1 }), second)
  } finally {
    runner.db.prepare = prepare
    runner.db.exec = exec
  }
  assert.ok(committed)
  assert.deepEqual(transactions, ['BEGIN', 'COMMIT'])
  assert.equal(runner.db.isTransaction, false)
  const changed = runner.listNodeEvidence('owner', id, 'each', { limit: 1 })
  assert.notEqual(changed.version, first.version)
  assert.deepEqual(changed.items, first.items)
  assert.equal(changed.nextOffset, null)
})

test('paged evidence refuses a replaced receipt link or tampered ports or facts', async t => {
  const { runner, peer } = setup(t)
  const id = runner.createRun(positional, 'owner')
  await runner.startRun(id, approve(runner, id))
  const page = runner.listNodeEvidence('owner', id, 'each')
  const query = field => peer.prepare(`UPDATE workflow_samples SET ${field}=? WHERE run_id=? AND node_id='each' AND item_key='1'`)
  const row = peer.prepare("SELECT * FROM workflow_samples WHERE run_id=? AND node_id='each' AND item_key='1'").get(id)
  for (const [field, value] of [
    ['receipt_digest', page.items[0].receiptDigest],
    ['receipt_digest', sha('missing')],
    ['outputs_json', '{"output":"tampered"}'],
    ['verified_facts_json', '[{}]'],
  ]) {
    query(field).run(value, id)
    assert.throws(() => runner.listNodeEvidence('owner', id, 'each', { offset: 1, limit: 1 }), { code: 'INVALID_STEP_RECEIPT' })
    assert.equal(runner.db.isTransaction, false)
    query(field).run(row[field], id)
  }
  assert.deepEqual(runner.listNodeEvidence('owner', id, 'each'), page)
})
