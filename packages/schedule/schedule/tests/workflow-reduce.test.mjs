/** Keyed reductions, durable aggregate evidence and serial chart dispatch. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkflowExecutionError } from '@deepseek-ai/dsh-gis-agent-planning'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { extensionFixture } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { receiptHash, reductionDigest, reductionMetric, verifyStepReceipt } from '../src/workflow-receipts.ts'

const empty = 'BUSINESS_DATA_EMPTY'
const rejected = 'BUSINESS_RULE_REJECTED'
const skipBusinessErrors = [empty, rejected]
const key = scene => JSON.stringify({ scene })
const failure = code => new WorkflowExecutionError('TOOL_FAILED', {
  cause: { message: 'Worker stopped', info: { name: 'HarnessError', code } },
})
const edge = (fromNodeId, toNodeId, fromPort = 'output', toPort = 'input') =>
  ({ edgeId: fromNodeId + '-' + toNodeId, fromNodeId, toNodeId, fromPort, toPort })

function workflow({ plot = true, skipPolicy = { skipBusinessErrors } } = {}) {
  const draft = {
    schemaVersion: 'gis-workflow.v2', workflowId: 'reduce', name: 'Aggregate', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxNodes: 10, maxFanOutItems: 3, maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false },
    nodes: [
      { kind: 'input', nodeId: 'data', params: { dataType: 'workspace-file[]', batch: {
        keyFields: ['scene'], sources: { files: {
          columns: { scene: 'string', path: 'path' }, inputs: { input: 'path' },
          rows: ['c', 'a', 'b'].map(scene => ({ scene, path: scene + '.nc' })),
        } },
      } } },
      { kind: 'fan_out', nodeId: 'each', params: { dataType: 'workspace-file' } },
      { kind: 'tool', nodeId: 'measure', toolName: 'gis_extension_run_operator',
        params: { capability_tag: 'measure', params: { scale: 1 } } },
      { kind: 'reduce', nodeId: 'stats', params: { strategy: 'numeric-summary', strategyVersion: 1, valueField: 'n', skipPolicy } },
      { kind: 'output', nodeId: 'aSummary', params: { dataType: 'reduce-summary' } },
      { kind: 'output', nodeId: 'bTable', params: { dataType: 'reduce-table' } },
    ],
    edges: [edge('data', 'each'), edge('each', 'measure'), edge('measure', 'stats', 'value'),
      edge('stats', 'aSummary', 'summary'), edge('stats', 'bTable', 'table')],
  }
  if (plot) {
    draft.nodes.push({ kind: 'tool', nodeId: 'plot', toolName: 'map.statistics.chart',
      params: { title: 'Measurements', xLabel: 'Scene', yLabel: 'Count', output: 'charts', formats: ['png'] } },
    { kind: 'output', nodeId: 'chartFiles', params: { dataType: 'chart-artifact[]' } })
    draft.edges.push(edge('stats', 'plot', 'chart', 'chart'), edge('plot', 'chartFiles', 'outputs'))
  }
  return draft
}

async function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-reduce-'))
  const { install, activate, extensions } = extensionFixture(root)
  activate(install())
  for (const scene of ['a', 'b', 'c']) writeFileSync(join(root, scene + '.nc'), scene)
  const calls = []
  const skips = new Map()
  const opened = []
  const controls = {}
  function open() {
    const runner = new GisWorkflowRunner(join(root, 'runs.sqlite'), { session: { header: { cwd: root } } }, async (_, request) => {
      const { nodeId, compiled, batch, bindings } = request
      const scene = batch && JSON.parse(batch.itemKey).scene
      calls.push(scene ?? nodeId)
      if (skips.has(scene)) throw failure(skips.get(scene))
      const nodeFingerprint = compiled.nodePlans.find(plan => plan.node.nodeId === nodeId).nodeFingerprint
      const result = { nodeFingerprint, verified: true, verifiedFacts: [], artifacts: [], callId: nodeId }
      if (nodeId === 'measure') {
        const n = { a: 1, b: 5, c: 9 }[scene]
        return { ...result, value: { value: { n, other: n + 1, sampled: scene === 'a' }, truncated: scene === 'c' } }
      }
      assert.equal(nodeId, 'plot')
      assert.equal(batch, undefined)
      controls.chart = bindings.chart
      await controls.onPlot?.()
      return { ...result, value: { outputs: ['chart.png'] } }
    }, extensions, { skipBusinessErrors })
    opened.push(runner)
    return runner
  }
  t.after(() => {
    for (const runner of opened) runner.close()
    rmSync(root, { recursive: true, force: true })
  })
  const runner = open()
  const draft = workflow(options)
  const prepare = async () => (await runner.prepareWorkflow(draft, { workspaceRoot: root })).workflow
  const id = runner.createRun(await prepare())
  function approve() {
    const { run, fence } = runner.getRunSnapshot(id)
    runner.approveRun(id, { ...run, ...fence, approvedBy: 'reviewer' })
    return fence
  }
  const fence = runner.acquireLease(id, 'owner', approve())
  async function revise() {
    runner.updateWorkflowRevision(id, await prepare(), runner.getRunSnapshot(id).fence)
    return approve()
  }
  return { root, open, runner, id, fence, calls, skips, controls, draft, revise }
}

test('each measured parent must identify its metric, unit and formula before aggregation can inherit them', () => {
  const metric = { name: 'distance', unit: 'm', definition: 'Planar distance', formulaVersion: '1' }
  const fact = { ...metric, sourceField: 'n', value: 1 }
  const first = { value: 1, facts: [fact] }
  assert.deepEqual(reductionMetric('n', [first]), metric)
  for (const key of Object.keys(metric)) {
    const incomplete = { ...fact }
    delete incomplete[key]
    assert.equal(reductionMetric('n', [first, { value: 1, facts: [incomplete] }]), undefined)
    assert.equal(reductionMetric('n', [first, { value: 1, facts: [{ ...fact, [key]: '  ' }] }]), undefined)
  }
})

test('keyed samples converge before inline chart and delivery bindings, with frozen SQLite v4 evidence', async t => {
  const { root, runner, id, fence, calls, skips, controls } = await setup(t)
  skips.set('b', empty)
  const snapshot = await runner.startRun(id, fence)
  assert.equal(snapshot.run.state, 'completed')
  assert.equal(runner.db.prepare('PRAGMA user_version').get().user_version, 4)
  assert.deepEqual(calls, ['a', 'b', 'c', 'plot'])
  const step = runner.getStepReceipt(id, 'stats')
  const { reduce, skippedBatchItems, collectedFrom } = step.metadata
  const { outputs, ...source } = reduce
  assert.equal(collectedFrom, 'measure')
  assert.equal(reduce.parentNodeId, 'measure')
  assert.equal(reduce.fromPort, 'value')
  assert.equal(reduce.batchNodeId, 'data')
  assert.equal(reduce.fanOutNodeId, 'each')
  assert.equal(reduce.params.strategyVersion, 1)
  assert.deepEqual(skippedBatchItems, [{ itemKey: key('b'), code: empty }])
  assert.deepEqual(step.upstreamReceiptDigests, ['a', 'c'].map(scene => runner.getStepReceipt(id, 'measure', key(scene)).receiptDigest))
  assert.deepEqual(controls.chart, { type: 'box_plot', groups: [{ name: 'Values', values: [1, 9] }] })
  assert.deepEqual(outputs.chart, controls.chart)
  assert.equal(outputs.summary.mean, 5)
  assert.equal(outputs.summary.sampled, true)
  assert.equal(outputs.summary.truncated, true)
  assert.deepEqual(outputs.table.rows.map(row => row.itemKey), ['a', 'b', 'c'].map(key))
  const completed = outputs.table.rows.filter(row => row.status === 'completed')
  const identity = rows => reductionDigest(source, rows, skippedBatchItems, step.upstreamReceiptDigests)
  assert.equal(identity(completed), step.inputDigest)
  for (const flag of ['sampled', 'truncated']) {
    assert.notEqual(identity(completed.map(row => ({ ...row, [flag]: false }))), step.inputDigest)
  }
  const node = snapshot.nodes.find(node => node.nodeId === 'stats')
  assert.deepEqual(node.outputs, outputs)
  assert.equal(receiptHash(outputs), step.metadata.outputsDigest)
  assert.equal(receiptHash(node.verifiedFacts), step.metadata.verifiedFactsDigest)
  assert.equal(node.verifiedFacts.find(fact => fact.name === 'mean').value, 5)
  for (const [sink, port] of [['aSummary', 'summary'], ['bTable', 'table'], ['plot', 'chart']]) {
    const next = runner.getStepReceipt(id, sink)
    assert.deepEqual(next.upstreamReceiptDigests, [step.receiptDigest])
    assert.deepEqual(next.metadata.inputBindings[sink === 'plot' ? 'chart' : 'input'], outputs[port])
  }
  assert.deepEqual(runner.getStepReceipt(id, 'chartFiles').metadata.inputBindings.input, ['chart.png'])
  for (const scene of ['a', 'b', 'c']) rmSync(join(root, scene + '.nc'))
  const bundle = runner.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
  assert.deepEqual(bundle.receipts.find(item => item.stepId === 'stats'), step)
  runner.db.prepare("UPDATE workflow_nodes SET verified_facts_json='[]' WHERE node_id='stats'").run()
  assert.equal(runner.verifyRunReceiptChain(id), false)
})

test('resume reuses matching evidence and invalidates the whole scalar tail after a parent receipt changes', async t => {
  const { runner, id, fence, calls, controls, revise } = await setup(t)
  controls.onPlot = () => runner.pauseRun(id, fence)
  assert.equal((await runner.startRun(id, fence)).run.state, 'paused')
  const original = runner.getStepReceipt(id, 'stats')
  delete controls.onPlot
  calls.length = 0
  assert.equal((await runner.resumeRun(id, fence)).run.state, 'completed')
  assert.deepEqual(calls, [])
  assert.deepEqual(runner.getStepReceipt(id, 'stats'), original)
  const revision = await revise()
  runner.db.prepare("UPDATE workflow_samples SET input_digest=NULL WHERE node_id='measure' AND item_key=?").run(key('a'))
  assert.equal((await runner.resumeRun(id, revision)).run.state, 'completed')
  assert.deepEqual(calls, ['a', 'plot'])
  const updated = runner.getStepReceipt(id, 'stats')
  assert.equal(updated.metadata.outputsDigest, original.metadata.outputsDigest)
  assert.notEqual(updated.inputDigest, original.inputDigest)
  assert.notEqual(updated.upstreamReceiptDigests[0], original.upstreamReceiptDigests[0])
  for (const node of ['stats', 'aSummary', 'bTable', 'plot', 'chartFiles']) assert.equal(runner.listStepReceipts(id, node).length, 2)
  assert.ok(runner.verifyRunReceiptChain(id))
})

test('strategy version and selected value field change the aggregate identity while retaining parent samples', async t => {
  const { runner, id, fence, calls, draft, revise } = await setup(t)
  await runner.startRun(id, fence)
  const params = draft.nodes.find(node => node.kind === 'reduce').params
  for (const patch of [{ strategyVersion: 2 }, { valueField: 'other' }]) {
    const prior = runner.getStepReceipt(id, 'stats')
    Object.assign(params, patch)
    calls.length = 0
    const snapshot = await runner.resumeRun(id, await revise())
    assert.equal(snapshot.run.state, 'completed')
    assert.deepEqual(calls, ['plot'])
    const current = runner.getStepReceipt(id, 'stats')
    assert.notEqual(current.inputDigest, prior.inputDigest)
    assert.deepEqual(current.upstreamReceiptDigests, prior.upstreamReceiptDigests)
    assert.equal(current.metadata.reduce.outputs.summary.median, patch.valueField ? 6 : 5)
    assert.ok(runner.verifyRunReceiptChain(id))
  }
})

test('a changed business code invalidates a paused aggregate even with identical completed parents', async t => {
  const { runner, id, fence, skips, calls, controls, revise } = await setup(t)
  skips.set('b', empty)
  controls.onPlot = () => runner.pauseRun(id, fence)
  await runner.startRun(id, fence)
  const original = runner.getStepReceipt(id, 'stats')
  delete controls.onPlot
  runner.db.prepare("UPDATE workflow_samples SET error_json=? WHERE node_id='measure' AND item_key=?")
    .run(JSON.stringify({ code: rejected, nodeId: 'measure' }), key('b'))
  calls.length = 0
  assert.equal((await runner.resumeRun(id, fence)).run.state, 'completed')
  const updated = runner.getStepReceipt(id, 'stats')
  assert.deepEqual(updated.upstreamReceiptDigests, original.upstreamReceiptDigests)
  assert.notEqual(updated.inputDigest, original.inputDigest)
  assert.deepEqual(updated.metadata.skippedBatchItems, [{ itemKey: key('b'), code: rejected }])
  assert.deepEqual(calls, ['plot'])
  skips.clear()
  skips.set('c', rejected)
  const revision = await revise()
  runner.db.prepare("UPDATE workflow_samples SET input_digest=NULL WHERE node_id='measure' AND item_key=?").run(key('c'))
  await runner.resumeRun(id, revision)
  const moved = runner.getStepReceipt(id, 'stats')
  assert.notEqual(moved.inputDigest, updated.inputDigest)
  assert.deepEqual(moved.metadata.skippedBatchItems, [{ itemKey: key('c'), code: rejected }])
  assert.ok(runner.verifyRunReceiptChain(id))
  runner.db.prepare("UPDATE workflow_samples SET error_json=? WHERE node_id='measure' AND item_key=?")
    .run(JSON.stringify({ code: empty }), key('c'))
  assert.equal(runner.verifyRunReceiptChain(id), false)
})

test('the reduce policy independently refuses unapproved codes and all-skipped batches by default', async t => {
  for (const [allowed, code] of [[[], 'UNAPPROVED_REDUCE_SKIP'], [[empty], 'ALL_REDUCE_ITEMS_SKIPPED']]) {
    const { runner, id, fence, skips, calls } = await setup(t, { skipPolicy: { skipBusinessErrors: allowed } })
    for (const scene of ['a', 'b', 'c']) skips.set(scene, empty)
    await assert.rejects(runner.startRun(id, fence), { code })
    assert.deepEqual(calls, ['a', 'b', 'c'])
    assert.equal(runner.getRunSnapshot(id).run.error.code, code)
    assert.equal(runner.getStepReceipt(id, 'stats'), undefined)
  }
})

for (const plot of [false, true]) {
  test('approved empty results keep summary and table' + (plot ? ' and refuse a chart binding' : ' in the export'), async t => {
    const { runner, id, fence, skips, calls } = await setup(t, { plot, skipPolicy: { skipBusinessErrors, allowAllSkipped: true } })
    for (const scene of ['a', 'b', 'c']) skips.set(scene, empty)
    if (plot) {
      await assert.rejects(runner.startRun(id, fence), { code: 'UNAVAILABLE_INPUT' })
      const { run, nodes } = runner.getRunSnapshot(id)
      assert.deepEqual(run.error, { code: 'UNAVAILABLE_INPUT', nodeId: 'plot' })
      assert.equal(nodes.find(node => node.nodeId === 'plot').state, 'failed')
      assert.equal(runner.getStepReceipt(id, 'plot'), undefined)
    } else {
      assert.equal((await runner.startRun(id, fence)).run.state, 'completed')
      const bundle = runner.exportRunReceipts(id)
      assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
    }
    assert.deepEqual(calls, ['a', 'b', 'c'])
    const step = runner.getStepReceipt(id, 'stats')
    assert.deepEqual(step.upstreamReceiptDigests, [])
    const { chart, summary, table } = step.metadata.reduce.outputs
    assert.equal(chart, null)
    assert.equal(summary.mean, null)
    assert.equal(summary.skippedCount, 3)
    assert.equal(table.rows.length, 3)
    assert.deepEqual(runner.getStepReceipt(id, 'aSummary').metadata.inputBindings.input, summary)
    assert.deepEqual(runner.getStepReceipt(id, 'bTable').metadata.inputBindings.input, table)
  })
}

test('system failures and unknown business codes cannot be skipped', async t => {
  for (const code of ['OOM', 'BUSINESS_UNEXPECTED']) {
    const { runner, id, fence, skips, calls } = await setup(t)
    skips.set('a', code)
    await assert.rejects(runner.startRun(id, fence), { code: 'TOOL_FAILED' })
    assert.deepEqual(calls, ['a'])
    assert.equal(runner.getRunSnapshot(id).run.error.code, code)
    assert.equal(runner.getStepReceipt(id, 'stats'), undefined)
  }
})

test('single-node reduction rejects an altered parent checkpoint before writing any result', async t => {
  const { runner, id, fence } = await setup(t)
  for (const node of ['data', 'each', 'measure']) await runner.runSingleNode(id, node, fence)
  runner.db.prepare("UPDATE workflow_samples SET outputs_json=? WHERE node_id='measure' AND item_key=?")
    .run(JSON.stringify({ value: { n: 99 } }), key('a'))
  await assert.rejects(runner.runSingleNode(id, 'stats', fence), { code: 'INVALID_STEP_RECEIPT' })
  assert.equal(runner.getStepReceipt(id, 'stats'), undefined)
})

test('takeover stops interrupted non-idempotent plotting without replaying the tool', async t => {
  const { runner, open, id, fence, controls, calls } = await setup(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  controls.onPlot = () => { entered.resolve(); return release.promise }
  const running = runner.startRun(id, fence)
  await Promise.race([entered.promise, running])
  const next = open()
  const resumed = next.acquireLease(id, 'successor', fence)
  release.resolve()
  await assert.rejects(running, { code: 'STALE_REVISION_OR_LEASE' })
  assert.equal(next.getRunSnapshot(id).run.error.code, 'UNVERIFIED_RESULT')
  assert.ok(next.getStepReceipt(id, 'stats'))
  assert.equal(next.getStepReceipt(id, 'plot'), undefined)
  await assert.rejects(next.resumeRun(id, resumed), { code: 'INVALID_STATE' })
  assert.deepEqual(calls, ['a', 'b', 'c', 'plot'])
})

test('a single chart dispatch cannot bypass stale aggregate evidence', async t => {
  const { runner, id, fence, skips, calls } = await setup(t)
  skips.set('b', empty)
  for (const node of ['data', 'each', 'measure', 'stats']) await runner.runSingleNode(id, node, fence)
  runner.db.prepare("UPDATE workflow_samples SET error_json=? WHERE node_id='measure' AND item_key=?")
    .run(JSON.stringify({ code: rejected, nodeId: 'measure' }), key('b'))
  await assert.rejects(runner.runSingleNode(id, 'plot', fence), { code: 'INVALID_STEP_RECEIPT' })
  assert.deepEqual(calls, ['a', 'b', 'c'])
  assert.equal(runner.getStepReceipt(id, 'plot'), undefined)
})
