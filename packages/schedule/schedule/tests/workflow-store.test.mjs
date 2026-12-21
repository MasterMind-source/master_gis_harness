/** Content-aware review, fenced execution and detached receipt export. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { externalIdentity } from '../../../gis/delivery-export/src/research-source.ts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { GisWorkflowStore } from '../src/workflow-store.ts'
import { verifyStepReceipt } from '../src/workflow-receipts.ts'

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

function setup(t, onCall) {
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
  }, undefined, { content: { authorize } })
  t.after(() => {
    if (runner.db.isOpen) runner.close()
    peer.close()
    rmSync(root, { recursive: true, force: true })
  })
  const prepare = (input = workflow) => runner.prepareWorkflow(input, { workspaceRoot, authorize })
  return { workspaceRoot, path, runner, calls, prepare }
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
  const id = runner.createRun(first.workflow)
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
