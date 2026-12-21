/** Durable keyed retries, business skips and terminal delivery tables. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkflowExecutionError } from '@deepseek-ai/dsh-gis-agent-planning'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { workflowBatchSummaryCsv, workflowBatchSummaryJson, workflowFanOutProgress } from '../src/workflow-batch-summary.ts'
import { verifyStepReceipt } from '../src/workflow-receipts.ts'

const policy = { skipBusinessErrors: ['BUSINESS_NO_VALID_PIXELS'] }
const spatial = { declaredCrs: 'EPSG:32654', declaredUnit: 'meter' }
const sha = value => createHash('sha256').update(value).digest('hex')
const key = region => JSON.stringify({ region, year: 2025 })
const error = (code, extra) => new WorkflowExecutionError('TOOL_FAILED', {
  cause: { message: 'private diagnostic', info: { code, name: 'HarnessError', ...extra } },
})
const wire = (fromNodeId, toNodeId, fromPort = 'output') =>
  ({ edgeId: fromNodeId + '-' + toNodeId, fromNodeId, fromPort, toNodeId, toPort: 'input' })

function workflow({ writes = false, regions = ['east', 'north', 'west'] } = {}) {
  const dataType = writes ? 'vector' : 'raster'
  return {
    schemaVersion: 'gis-workflow.v2', workflowId: 'batch-resume', revision: 1, name: 'Batch resume', assetSnapshotDigest: 'none',
    budget: { maxNodes: 8, maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 3 },
    nodes: [
      { nodeId: 'source', kind: 'input', ...spatial, params: { dataType: dataType + '[]', batch: {
        keyFields: ['region', 'year'],
        sources: { data: { columns: { region: 'string', year: 'year', path: 'path' }, inputs: { input: 'path' },
          rows: regions.map(region => ({ region, year: 2025, path: region + (writes ? '.gpkg' : '.tif') })) } },
        ...(writes && { outputs: { output: 'out/{region}.gpkg' } }),
      } } },
      { nodeId: 'each', kind: 'fan_out', params: { dataType } },
      { nodeId: 'work', kind: 'tool', toolName: writes ? 'vector.geometry.repair' : 'raster.inspect',
        params: writes ? { output: 'out.gpkg' } : {} },
      { nodeId: 'collect', kind: 'output', params: { dataType: writes ? 'vector[]' : 'raster-descriptor[]' } },
    ],
    edges: [wire('source', 'each'), wire('each', 'work'), wire('work', 'collect', writes ? 'output' : 'result')],
  }
}

function result(request, artifacts = []) {
  const { compiled, nodeId, bindings } = request
  const plan = compiled.nodePlans.find(step => step.node.nodeId === nodeId)
  const path = request.batch.outputTargets.output ?? bindings.input
  return { nodeFingerprint: plan.nodeFingerprint, verified: true, callId: nodeId, verifiedFacts: [], artifacts,
    value: { output: { path }, result: { path } } }
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'gis-batch-resume-'))
  const path = join(root, 'workflow.sqlite')
  for (const region of ['east', 'north', 'west', 'north-new', '𐀀', '中', '\uE000']) {
    for (const ext of ['.gpkg', '.tif']) writeFileSync(join(root, region + ext), region)
  }
  const opened = new Set()
  t.after(() => {
    for (const runner of opened) runner.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    open(execute, batchPolicy = policy) {
      const runner = new GisWorkflowRunner(path, { session: { header: { cwd: root } } }, execute, undefined, batchPolicy)
      opened.add(runner)
      return runner
    },
    close(runner) {
      opened.delete(runner)
      runner.close()
    },
  }
}

function approve(runner, id) {
  const { run, fence } = runner.getRunSnapshot(id)
  runner.approveRun(id, { ...run, ...fence, approvedBy: 'reviewer' })
  return fence
}

async function prepare(runner, input) {
  return (await runner.prepareWorkflow(input, { workspaceRoot: runner.agent.session.header.cwd })).workflow
}

async function ready(runner, input = workflow()) {
  const id = runner.createRun(await prepare(runner, input), 'owner-session')
  return { id, fence: runner.acquireLease(id, 'owner', approve(runner, id)) }
}

test('restart and a successor revision reuse exact checkpoints and retain overwritten sample history', async t => {
  const { open, close } = setup(t)
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const previous = open(async (_, request) => {
    if (request.batch.itemKey === key('north')) {
      entered.resolve()
      await finish.promise
    }
    return result(request)
  })
  const input = workflow()
  const { id, fence } = await ready(previous, input)
  const interrupted = previous.startRun(id, fence)
  await entered.promise
  const east = previous.getStepReceipt(id, 'work', key('east'))
  const calls = []
  const current = open((_agent, request) => { calls.push(request.batch.itemKey); return result(request) })
  const resumed = current.acquireLease(id, 'new-owner', fence)
  finish.resolve()
  await assert.rejects(interrupted, { code: 'STALE_REVISION_OR_LEASE' })
  close(previous)
  await current.resumeRun(id, resumed)
  assert.deepEqual(calls.splice(0), [key('north'), key('west')])
  assert.deepEqual(current.getStepReceipt(id, 'work', key('east')), east)
  assert.equal(current.exportBatchSummary(id).rows[0].status, 'reused')
  const before = current.listStepReceipts(id, 'work')

  input.nodes[0].params.batch.sources.data.rows[1].path = 'north-new.tif'
  const rev2 = current.updateWorkflowRevision(id, await prepare(current, input), resumed)
  current.db.prepare("UPDATE workflow_samples SET input_digest=NULL WHERE run_id=? AND node_id='work' AND item_key=?")
    .run(id, key('west'))
  approve(current, id)
  const completed = await current.startRun(id, rev2)
  assert.equal(completed.run.state, 'completed')
  assert.deepEqual(calls.splice(0), [key('north'), key('west')])
  for (const region of ['east', 'north', 'west']) {
    const original = before.find(step => step.itemKey === key(region))
    const steps = current.listStepReceipts(id, 'work', key(region))
    assert.deepEqual(steps[0], original)
    const final = current.getStepReceipt(id, 'work', key(region))
    assert.equal(steps.length, region === 'east' ? 1 : 2)
    assert.equal(final.revision, region === 'east' ? 1 : 2)
    assert.ok(completed.samples.find(sample => sample.nodeId === 'work' && sample.itemKey === key(region)).inputDigest)
  }
  const bundle = current.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
  assert.deepEqual(current.exportBatchSummary(id).rows.map(row => row.status), ['reused', 'completed', 'completed'])

  // Change an upstream receipt without changing the row digest.
  const rev3 = current.updateWorkflowRevision(id, await prepare(current, input), { ...rev2, preserveApprovalIfSafe: true })
  current.db.prepare("UPDATE workflow_samples SET input_digest=NULL WHERE run_id=? AND node_id='each' AND item_key=?")
    .run(id, key('east'))
  await current.startRun(id, rev3)
  assert.deepEqual(calls, [key('east')])
  assert.equal(current.listStepReceipts(id, 'work', key('east')).length, 2)
})

test('a changed row publishes to its newly approved destination and retains the earlier receipt and file', async t => {
  const { open, root } = setup(t)
  const calls = []
  const current = open((_, request) => {
    const { itemKey, outputTargets } = request.batch
    calls.push(itemKey)
    const content = request.bindings.input
    const path = outputTargets.output
    const targetPath = join(root, path)
    const stagedPath = join(root, path + '.stage')
    writeFileSync(stagedPath, content)
    const sha256 = sha(content)
    const confirm = request.beforeCommit([{ artifactPath: path, stagedPath, targetPath, sha256 }])
    linkSync(stagedPath, targetPath)
    confirm()
    return result(request, [{ path, sha256, sizeBytes: Buffer.byteLength(content) }])
  })
  const input = workflow({ writes: true })
  const manifest = input.nodes[0].params.batch
  manifest.outputs.output = '{region}-{generation}.gpkg'
  manifest.sources.data.columns.generation = 'string'
  for (const row of manifest.sources.data.rows) row.generation = 'first'
  const { id, fence } = await ready(current, input)
  await current.startRun(id, fence)
  const original = current.getStepReceipt(id, 'work', key('north'))
  calls.length = 0
  Object.assign(manifest.sources.data.rows[1], { path: 'north-new.gpkg', generation: 'second' })
  const revision = current.updateWorkflowRevision(id, await prepare(current, input), fence)
  approve(current, id)
  await current.startRun(id, revision)
  assert.deepEqual(calls, [key('north')])
  const [first, second] = current.listStepReceipts(id, 'work', key('north'))
  assert.deepEqual(first, original)
  assert.deepEqual(second.outputArtifacts.map(artifact => artifact.path), ['north-second.gpkg'])
  assert.equal(readFileSync(join(root, 'north-first.gpkg'), 'utf8'), 'north.gpkg')
  assert.equal(readFileSync(join(root, 'north-second.gpkg'), 'utf8'), 'north-new.gpkg')
  assert.deepEqual(current.exportBatchSummary(id).rows[1].outputs,
    [{ path: 'north-second.gpkg', receiptDigest: second.receiptDigest }])
})

test('single-node repair of a legacy checkpoint invalidates its completed collection', async t => {
  const calls = []
  const current = setup(t).open((_, request) => { calls.push(request.batch.itemKey); return result(request) })
  const input = workflow()
  const { id, fence } = await ready(current, input)
  await current.startRun(id, fence)
  const collected = current.getStepReceipt(id, 'collect')
  const revision = current.updateWorkflowRevision(id, await prepare(current, input), { ...fence, preserveApprovalIfSafe: true })
  current.db.prepare("UPDATE workflow_samples SET input_digest=NULL WHERE run_id=? AND node_id='work' AND item_key=?")
    .run(id, key('north'))
  calls.length = 0
  assert.equal((await current.runSingleNode(id, 'work', revision)).run.state, 'ready')
  assert.deepEqual(calls, [key('north')])
  assert.equal(current.getStepReceipt(id, 'collect'), undefined)
  await current.startRun(id, revision)
  assert.notEqual(current.getStepReceipt(id, 'collect').receiptDigest, collected.receiptDigest)
  assert.ok(current.verifyRunReceiptChain(id))
})

for (const publication of ['none', 'renamed', 'unpublished']) {
  test('takeover refuses an interrupted non-idempotent sample with publication ' + publication, async t => {
    const { open, root } = setup(t)
    const entered = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const old = open(async (_, request) => {
      if (publication !== 'none') {
        const stagedPath = join(root, 'stage')
        const targetPath = join(root, 'target')
        writeFileSync(stagedPath, 'artifact')
        request.beforeCommit([{ artifactPath: request.batch.outputTargets.output, stagedPath, targetPath, sha256: sha('artifact') }])
        if (publication === 'renamed') renameSync(stagedPath, targetPath)
      }
      entered.resolve()
      await finish.promise
      throw error('BUSINESS_NO_VALID_PIXELS')
    })
    const { id, fence } = await ready(old, workflow({ writes: true }))
    const interrupted = old.startRun(id, fence)
    await entered.promise
    const current = open(() => assert.fail('A non-idempotent call must not dispatch again'))
    const resumed = current.acquireLease(id, 'new-owner', fence)
    const snapshot = current.getRunSnapshot(id)
    assert.equal(snapshot.run.error.code, 'UNVERIFIED_RESULT')
    assert.equal(snapshot.run.publicationIntent, null)
    assert.deepEqual(snapshot.artifacts.map(item => item.publicationState),
      publication === 'none' ? [] : [publication === 'renamed' ? 'published' : 'rolled_back'])
    assert.equal(current.getStepReceipt(id, 'work', key('east')), undefined)
    assert.deepEqual(current.exportBatchSummary(id).rows.map(row => row.status), ['failed', 'aborted', 'aborted'])
    await assert.rejects(current.resumeRun(id, resumed), { code: 'INVALID_STATE' })
    finish.resolve()
    await assert.rejects(interrupted, { code: 'STALE_REVISION_OR_LEASE' })
  })
}

test('business skips remain durable and a collection excludes skipped values with explicit metadata', async t => {
  const { open } = setup(t)
  const seen = []
  const current = open((_, request) => {
    const { itemKey, outputTargets } = request.batch
    seen.push(itemKey)
    if (itemKey === key('north')) throw error('BUSINESS_NO_VALID_PIXELS')
    const path = outputTargets.output
    return result(request, [{ path, sha256: sha(path), sizeBytes: 1 }])
  })
  const input = workflow({ writes: true })
  input.nodes.push({ nodeId: 'individual', kind: 'output', params: { dataType: 'vector' } })
  input.edges.push(wire('work', 'individual'))
  const { id, fence } = await ready(current, input)
  const snapshot = await current.startRun(id, fence)
  assert.equal(snapshot.run.state, 'completed')
  assert.deepEqual(seen, [key('east'), key('north'), key('west')])
  for (const node of ['work', 'individual']) {
    const skipped = snapshot.samples.find(sample => sample.nodeId === node && sample.itemKey === key('north'))
    assert.equal(skipped.state, 'skipped_business_error')
    assert.equal(skipped.error.code, 'BUSINESS_NO_VALID_PIXELS')
    assert.equal(current.getStepReceipt(id, node, key('north')), undefined)
  }
  const collected = current.getStepReceipt(id, 'collect')
  assert.deepEqual(collected.metadata.inputBindings.input, [{ path: 'out/east.gpkg' }, { path: 'out/west.gpkg' }])
  assert.deepEqual(collected.metadata.skippedBatchItems, [{ itemKey: key('north'), code: 'BUSINESS_NO_VALID_PIXELS' }])
  assert.ok(current.verifyRunReceiptChain(id))
  const bundle = current.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
  assert.throws(() => current.exportBatchSummary(id, 'another-session'), { code: 'RUN_NOT_FOUND' })
  const report = current.exportBatchSummary(id, 'owner-session')
  assert.deepEqual(report.counts, { total: 3, completed: 2, reused: 0, skipped_business_error: 1, failed: 0, aborted: 0 })
  assert.deepEqual(JSON.parse(workflowBatchSummaryJson(report)), report)
  assert.deepEqual(report.rows[0].dimensions, { region: 'east', year: 2025 })
  assert.deepEqual(report.rows[0].outputs,
    [{ path: 'out/east.gpkg', receiptDigest: current.getStepReceipt(id, 'work', key('east')).receiptDigest }])
  assert.equal(report.rows[1].error.code, 'BUSINESS_NO_VALID_PIXELS')
  const csv = workflowBatchSummaryCsv(report)
  const records = csv.trimEnd().split('\r\n').map(line => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/gu)]
    .map(match => match[1].replaceAll('""', '"')))
  const [header, ...data] = records
  const decoded = data.map(values => Object.fromEntries(header.map((name, index) => [name, values[index]])))
  assert.equal(decoded[0].itemKey, report.rows[0].itemKey)
  assert.equal(decoded[0].inputDigest, report.rows[0].inputDigest)
  assert.deepEqual(JSON.parse(decoded[0].dimensions), report.rows[0].dimensions)
  assert.deepEqual(JSON.parse(decoded[0].outputs), report.rows[0].outputs)
  assert.equal(decoded[1].status, 'skipped_business_error')
  assert.equal(decoded[1].errorCode, 'BUSINESS_NO_VALID_PIXELS')
  assert.equal(decoded[1].errorSummary, report.rows[1].error.summary)
  assert.deepEqual(JSON.parse(decoded.at(-1).counts), report.counts)
  assert.ok(!csv.includes('private diagnostic'))
})

test('a revision reopens business skips before an unrelated single node can finish the run', async t => {
  const calls = []
  const current = setup(t).open((_, request) => {
    calls.push(request.batch.itemKey)
    if (request.batch.itemKey === key('north') && calls.length === 2) throw error('BUSINESS_NO_VALID_PIXELS')
    return result(request)
  })
  const input = workflow({ regions: ['east', 'north'] })
  const { id, fence } = await ready(current, input)
  await current.startRun(id, fence)
  assert.equal(current.exportBatchSummary(id).counts.skipped_business_error, 1)
  input.nodes.push({ nodeId: 'extra', kind: 'input', params: { dataType: 'string', value: 'extra' } })
  const revision = current.updateWorkflowRevision(id, await prepare(current, input), fence)
  const revised = current.getRunSnapshot(id)
  assert.notEqual(revised.nodes.find(node => node.nodeId === 'work').state, 'completed')
  assert.equal(revised.samples.find(sample => sample.nodeId === 'work' && sample.itemKey === key('north')).state, 'pending')
  approve(current, id)
  const partial = await current.runSingleNode(id, 'extra', revision)
  assert.equal(partial.run.state, 'ready')
  assert.equal(current.verifyRunReceiptChain(id), false)
  assert.throws(() => current.exportRunReceipts(id), { code: 'INVALID_STEP_RECEIPT' })
  assert.throws(() => current.exportBatchSummary(id), { code: 'INVALID_STATE' })
  assert.equal((await current.resumeRun(id, revision)).run.state, 'completed')
  assert.deepEqual(calls, [key('east'), key('north'), key('north')])
  assert.equal(current.exportBatchSummary(id).counts.aborted, 0)
  assert.ok(current.verifyRunReceiptChain(id))
  const bundle = current.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
})

test('a completed node cannot hide a missing, substituted, unfinished or unverified sample', async t => {
  for (const mutation of [
    ...['pending', 'pending_reuse', 'running', 'failed', 'aborted'].map(state => `UPDATE workflow_samples SET state='${state}'`),
    "UPDATE workflow_samples SET state='skipped_business_error',receipt_digest=NULL,error_json='{}'",
    'UPDATE workflow_samples SET receipt_digest=NULL',
    "UPDATE workflow_samples SET item_key='unexpected'",
    'DELETE FROM workflow_samples',
  ]) {
    const current = setup(t).open((_, request) => result(request))
    const { id, fence } = await ready(current)
    await current.startRun(id, fence)
    current.db.prepare(mutation + " WHERE node_id='work' AND item_key=?").run(key('north'))
    assert.equal(current.verifyRunReceiptChain(id), false, mutation)
    assert.throws(() => current.exportRunReceipts(id), { code: 'INVALID_STEP_RECEIPT' })
  }
})

test('all skipped composite keys follow Unicode code point order across receipts and summaries', async t => {
  const current = setup(t).open(() => { throw error('BUSINESS_NO_VALID_PIXELS') })
  const regions = ['𐀀', '中', '\uE000']
  const { id, fence } = await ready(current, workflow({ regions }))
  await current.startRun(id, fence)
  const expected = ['中', '\uE000', '𐀀'].map(key)
  const bundle = current.exportRunReceipts(id)
  assert.deepEqual(bundle.receipts.at(-1).metadata.skippedBatchItems.map(skip => skip.itemKey), expected)
  assert.deepEqual(current.exportBatchSummary(id).rows.map(row => row.itemKey), expected)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
})

test('a business error after publication cannot settle as a skip', async t => {
  const { open, root } = setup(t)
  const current = open((_, request) => {
    const stagedPath = join(root, 'stage')
    const targetPath = join(root, 'target')
    writeFileSync(stagedPath, 'published')
    const confirm = request.beforeCommit([{
      artifactPath: request.batch.outputTargets.output, stagedPath, targetPath, sha256: sha('published'),
    }])
    renameSync(stagedPath, targetPath)
    confirm()
    throw error('BUSINESS_NO_VALID_PIXELS')
  })
  const { id, fence } = await ready(current, workflow({ writes: true }))
  await assert.rejects(current.startRun(id, fence), { code: 'TOOL_FAILED' })
  assert.equal(current.getRunSnapshot(id).artifacts[0].publicationState, 'published')
  assert.equal(current.getStepReceipt(id, 'work', key('east')), undefined)
  assert.deepEqual(current.exportBatchSummary(id).rows.map(row => row.status), ['failed', 'aborted', 'aborted'])
})

test('cancelling before dispatch retains every planned key in the terminal report', async t => {
  const current = setup(t).open(() => assert.fail('Unexpected dispatch'))
  const { id, fence } = await ready(current)
  current.cancelRun(id, fence)
  const report = current.exportBatchSummary(id)
  assert.equal(report.counts.aborted, 3)
  assert.deepEqual(report.rows.map(row => row.itemKey), [key('east'), key('north'), key('west')])
})

test('a collection can be empty when every planned key has a business skip', async t => {
  const current = setup(t).open(() => { throw error('BUSINESS_NO_VALID_PIXELS') })
  const { id, fence } = await ready(current)
  await current.startRun(id, fence)
  const receipt = current.getStepReceipt(id, 'collect')
  assert.deepEqual(receipt.metadata.inputBindings.input, [])
  assert.deepEqual(receipt.upstreamReceiptDigests, [])
  assert.equal(receipt.metadata.skippedBatchItems.length, 3)
  assert.equal(current.exportBatchSummary(id).counts.skipped_business_error, 3)
  const bundle = current.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
})

for (const [label, failure, code, batchPolicy] of [
  ['default policy', error('BUSINESS_NO_VALID_PIXELS'), 'BUSINESS_NO_VALID_PIXELS', {}],
  ['non-allowed business code', error('BUSINESS_DATA_EMPTY'), 'BUSINESS_DATA_EMPTY', policy],
  ['OOM', error('OOM'), 'OOM', policy],
  ['memory limit', error('MEMORY_LIMIT'), 'MEMORY_LIMIT', policy],
  ['resource limit with a business-shaped code', error('BUSINESS_NO_VALID_PIXELS', { name: 'ToolLimitError', metrics: { ram: 1 } }),
    'TOOL_FAILED', policy],
  ['sandbox fault', error('SANDBOX_ERROR'), 'SANDBOX_ERROR', policy],
  ['invalid signature', error('INVALID_SIGNATURE'), 'INVALID_SIGNATURE', policy],
  ['path traversal', error('PATH_DENIED'), 'PATH_DENIED', policy],
  ['permission', Object.assign(new Error('private path'), { code: 'EACCES' }), 'EACCES', policy],
  ['quota', error('EDQUOT'), 'EDQUOT', policy],
  ['snapshot drift', new WorkflowExecutionError('ASSET_SNAPSHOT_DRIFT'), 'ASSET_SNAPSHOT_DRIFT', policy],
  ['unknown failure', new Error('BUSINESS_NO_VALID_PIXELS'), 'EXECUTION_FAILED', policy],
  ['ambiguous publication', error('BUSINESS_NO_VALID_PIXELS', { publicationOutcome: 'unknown' }), 'PUBLICATION_UNKNOWN', policy],
]) test(label + ' aborts the batch and reports every unstarted key', async t => {
  const calls = []
  const current = setup(t).open((_, request) => { calls.push(request.batch.itemKey); throw failure }, batchPolicy)
  const { id, fence } = await ready(current)
  await assert.rejects(current.startRun(id, fence), thrown => thrown === failure)
  assert.deepEqual(calls, [key('east')])
  assert.equal(current.getRunSnapshot(id).run.error.code, code)
  const report = current.exportBatchSummary(id)
  assert.deepEqual(report.rows.map(row => row.status), ['failed', 'aborted', 'aborted'])
  assert.equal(report.rows[0].error.code, code)
  assert.equal(report.rows[0].steps.find(step => step.nodeId === 'work').receiptDigest, null)
  await assert.rejects(current.resumeRun(id, fence), { code: 'INVALID_STATE' })
})

test('live step progress uses terminal batch outcomes and separates pending reuse from confirmed reuse', () => {
  const states = ['completed', 'completed', 'skipped_business_error', 'failed', 'pending_reuse', 'pending', 'running']
  const samples = states.map((state, index) => ({ state, nodeId: 'work', params: { reused: index === 1 || index === 4 } }))
  samples.push({ state: 'completed', nodeId: 'each', params: { reused: false } })
  const counts = state => workflowFanOutProgress({ run: { state, workflow: workflow() }, samples, nodes: [] }).get('work')
  const settled = { total: 7, completed: 2, succeeded: 1, reused: 1, skipped: 1, failed: 1 }
  assert.deepEqual(counts('running'), { ...settled, pending: 2, running: 1, aborted: 0 })
  assert.deepEqual(counts('failed'), { ...settled, pending: 0, running: 0, aborted: 3 })
})
