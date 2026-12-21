import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { planCapabilityGap } from '@deepseek-ai/dsh-gis-agent-planning'
import { runWorkflowNode } from '../../../gis/agent-planning/src/workflow-execution.ts'
import { extensionFixture, inspectingDispatch } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { installProcessing, processingReply, qgisTool } from '../../../gis/agent-planning/tests/fixtures/workflow-qgis.mjs'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'
import { verifyStepReceipt } from '../src/workflow-receipts.ts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'

test('Session draft backfill creates a separately approved run and projects signed Processing readback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-qgis-host-'))
  const store = extensionFixture(root)
  const databasePath = join(root, 'workflow.sqlite')
  const ctx = new Context()
  const script = installProcessing(store, 'script')
  const model = installProcessing(store, 'model')
  let malformed = false
  const { ctx: dispatch, agent } = inspectingDispatch(call => {
    const { algorithmId } = JSON.parse(call.arguments)
    const reply = processingReply(call, algorithmId === 'qgis_script' ? script : model, algorithmId === 'qgis_model')
    if (malformed) reply.output.files[1].relative_path = '../outside.gpkg'
    return reply
  })
  agent.session.header = { cwd: root }
  ctx.provide('agents', new Map([[agent.id, agent]]))
  ctx.provide('gisAgentPlanning', { extensions: store.extensions })
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const previous = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  try {
    await ctx.plugin(GisWorkflowDagHost, { databasePath })
  } finally {
    if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previous
  }
  const host = ctx.gisWorkflowDag
  const runner = new GisWorkflowRunner(databasePath, agent,
    (owner, request, signal) => runWorkflowNode(dispatch, owner, request, signal, store.extensions), store.extensions)
  try {
    const completed = []
    for (const [item, directory] of [[script, false], [model, true]]) {
      const { expectedBinding, workflow } = item
      const { output } = workflow.nodes[0].params
      const draft = host.saveSessionDraft(agent, workflow)
      const handoff = host.requestDraftCreation(agent, draft, 'extension',
        planCapabilityGap({ status: 'missing', capability: expectedBinding.kind }))
      const backfill = { ...draft, handoffId: handoff.handoffId,
        snapshotId: expectedBinding.snapshot_id, manifestDigest: expectedBinding.manifest_sha256 }
      store.activate()
      await assert.rejects(host.backfillSessionDraft(agent, backfill), { code: 'EXTENSION_NOT_ACTIVE' })
      store.activate(item)
      const { run } = await host.backfillSessionDraft(agent, backfill)
      assert.equal(run.state, 'awaiting_approval')
      assert.notEqual(run.runId, draft.draftId)
      assert.equal((await ctx.gisWorkflowDagTools.validate({ workflow: run.workflow }, { agent })).ok, true)
      assert.deepEqual(run.workflow.nodes[0].extensionBinding, expectedBinding)
      const { fence } = runner.getRunSnapshot(run.runId)
      const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
      runner.approveRun(run.runId, { ...fence, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, approvedBy: 'reviewer' })
      const lease = runner.acquireLease(run.runId, 'test-owner', fence)
      const snapshot = await runner.startRun(run.runId, lease)
      assert.equal(snapshot.run.state, 'completed', JSON.stringify(snapshot.run.error))
      const paths = directory ? [`${output}/a.gpkg`, `${output}/b.gpkg`] : [output]
      assert.deepEqual(snapshot.artifacts.map(artifact => artifact.artifactPath).sort(), paths)
      completed.push({ runId: run.runId, item, paths })
    }

    malformed = true
    const id = runner.createRun(model.workflow, agent.session.id)
    const { run, fence } = runner.getRunSnapshot(id)
    const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = run
    runner.approveRun(id, { ...fence, graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest, approvedBy: 'reviewer' })
    await assert.rejects(runner.startRun(id, runner.acquireLease(id, 'test-owner', fence)), { code: 'TOOL_FAILED' })
    const rejected = runner.getRunSnapshot(id)
    assert.equal(rejected.run.state, 'failed')
    assert.deepEqual(runner.listStepReceipts(id), [])
    assert.deepEqual(rejected.artifacts, [])

    rmSync(store.extensions.storeRoot, { recursive: true, force: true })
    for (const { runId, item, paths } of completed) {
      const bundle = host.exportRunReceipts(agent.session.id, runId)
      const [receipt] = bundle.receipts
      assert.equal(receipt.toolName, qgisTool)
      assert.equal(verifyStepReceipt(receipt), true)
      assert.equal(receipt.metadata.producerReceiptDigests.length, 1)
      assert.deepEqual(receipt.metadata.extensionSnapshot, item.expectedBinding)
      assert.equal(receipt.metadata.qgisProcessing.artifactSha256, item.artifactSha256)
      assert.deepEqual(receipt.metadata.qgisProcessing.outputs, paths.map(path => ({ path, crs: 'EPSG:26918',
        layer: 'result', featureCount: 3 })))
      assert.deepEqual(receipt.outputArtifacts.map(({ path, sizeBytes }) => [path, sizeBytes]), paths.map(path => [path, 12]))
    }
    using db = new DatabaseSync(databasePath, { readOnly: true })
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
  } finally {
    runner.close()
  }
})
