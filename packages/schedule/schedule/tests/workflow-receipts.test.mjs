/** Durable GIS receipt publication, verification and migration without Session reads. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { compileGisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning'
import { claimReceipt, persistReceipt, readReceipt, receiptHash } from '../src/workflow-receipts.ts'
import {
  GisWorkflowRunner, GisWorkflowStore, verifyStepReceipt, WorkflowReceiptError, workflowBatchSummaryJson, workflowBatchSummaryCsv,
} from '../src/index.ts'

const budget = { maxNodes: 8, maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 3 }
const base = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'ledger', name: 'Ledger', revision: 1, assetSnapshotDigest: 'a'.repeat(64), budget,
  nodes: [{ nodeId: 'list', kind: 'tool', toolName: 'gis.asset.list', params: { verify: true, random_seed: 0 } }], edges: [],
}
const vector = {
  ...base,
  nodes: [
    { nodeId: 'source', kind: 'input', params: { dataType: 'vector', path: 'in.gpkg' }, declaredCrs: 'EPSG:26918', declaredUnit: 'meter' },
    { nodeId: 'repair', kind: 'tool', toolName: 'vector.geometry.repair', params: { output: 'fixed.gpkg' } },
    { nodeId: 'sink', kind: 'output', params: { dataType: 'vector' } },
  ],
  edges: ['source', 'repair'].map((fromNodeId, index) => ({
    edgeId: fromNodeId, fromNodeId, fromPort: 'output', toNodeId: index ? 'sink' : 'repair', toPort: 'input',
  })),
}
const hash = text => createHash('sha256').update(text).digest('hex')
const file = { path: 'fixed.gpkg', sha256: hash('data'), sizeBytes: 4 }
function result({ compiled, nodeId }, artifact = file) {
  return {
    nodeFingerprint: compiled.nodePlans.find(p => p.node.nodeId === nodeId).nodeFingerprint,
    callId: 'native-1', verified: true, verifiedFacts: [], artifacts: [artifact], receiptDigests: [hash('native')],
    value: { output: artifact, sandbox: { image_digest: 'sha256:' + hash('image') } },
  }
}
function setup(t, execute = (_, request) => result(request)) {
  const root = mkdtempSync(join(import.meta.dirname, '.receipts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'workflow.sqlite')
  const runner = new GisWorkflowRunner(path, { get session() { assert.fail('unexpected Session access') } }, execute)
  t.after(() => { if (runner.db.isOpen) runner.close() })
  return { root, path, runner }
}
function ready(runner, workflow = base) {
  const id = runner.createRun(workflow, 'owner')
  const { run, fence } = runner.getRunSnapshot(id)
  runner.approveRun(id, { ...run, ...fence, approvedBy: 'operator' })
  return { id, fence: runner.acquireLease(id, 'host', fence) }
}
function publish(root, request) {
  const stagedPath = join(root, 'stage')
  const targetPath = join(root, file.path)
  writeFileSync(stagedPath, 'data')
  const confirm = request.beforeCommit([{ artifactPath: file.path, sha256: file.sha256, stagedPath, targetPath }])
  renameSync(stagedPath, targetPath)
  confirm()
}

test('stores independent Atlas QA coverage beside layout QA and verifies legacy v4 receipts', t => {
  const { runner } = setup(t)
  const { id } = ready(runner)
  const { run } = runner.getRunSnapshot(id)
  const [plan] = compileGisWorkflowV2(base).nodePlans
  const claim = () => ({
    ...claimReceipt(runner.db, plan, { ...run, bindings: {}, itemKey: '', attempt: 1 }, []),
    toolName: 'map.produce_cartography',
  })
  const metrics = { blankRatio: 0.5, edgeClipRatio: 0, clippedEdges: [], contrastRatio: 5, labelOverlapRate: 0 }
  const layout = { file: 'layout.png', bytes: 30, sha256: hash('layout') }
  const legacy = {
    maxRounds: 3, selectedRound: 1, selectedArtifact: layout, stopReason: 'passed',
    rounds: [{ round: 1, adjustments: {}, metrics, pngSha256: layout.sha256 }],
  }
  const pages = [0, 3].map((pageIndex, i) => ({
    pageIndex, pageNumber: pageIndex + 1, metrics,
    artifact: { file: i === 0 ? 'atlas-preview.png' : 'atlas-qa-004.png', bytes: 50 + i, sha256: hash(String(i)) },
  }))
  const atlas = { mode: 'even', maxPages: 2, totalPageCount: 4, pages, passed: true,
    coverage: { inspectedPageCount: 2, ratio: 0.5, complete: false } }
  const manifest = { pages: [{}, {}, {}, {}], files: [layout, ...pages.map(page => page.artifact)] }
  const commit = visualQa => persistReceipt(runner.db, claim(), [], {
    ports: {},
    result: { ...result({ compiled: compileGisWorkflowV2(base), nodeId: 'list' }), value: { manifest: { ...manifest, visualQa } } },
  })
  const legacyDigest = commit(legacy)
  assert.throws(() => commit({ ...legacy, atlas: { ...atlas, coverage: { ...atlas.coverage, ratio: 1 } } }), WorkflowReceiptError)
  assert.throws(() => commit({ ...legacy, atlas: { ...atlas, totalPageCount: 5 } }), WorkflowReceiptError)
  const alteredPages = [{ ...pages[0], artifact: { ...pages[0].artifact, sha256: hash('other') } }, pages[1]]
  assert.throws(() => commit({ ...legacy, atlas: { ...atlas, pages: alteredPages } }), WorkflowReceiptError)
  const digest = commit({ ...legacy, atlas })
  const [oldRow, currentRow] = runner.db.prepare('SELECT * FROM workflow_step_receipts ORDER BY execution_seq').all()
  const old = readReceipt(oldRow)
  const current = readReceipt(currentRow)
  assert.equal(runner.db.prepare('PRAGMA user_version').get().user_version, 4)
  assert.equal(old.receiptDigest, legacyDigest)
  assert.deepEqual(old.metadata.visualQa, legacy)
  assert.equal(current.receiptDigest, digest)
  assert.deepEqual(current.metadata.visualQa, { ...legacy, atlas })
  assert.notEqual(current.receiptDigest, old.receiptDigest)
  assert.equal(current.paramsDigest, old.paramsDigest)
  assert.equal(current.inputDigest, old.inputDigest)
  assert.equal(current.dagDigest, old.dagDigest)
  assert.deepEqual(current.upstreamReceiptDigests, old.upstreamReceiptDigests)
  current.metadata.visualQa.atlas.coverage.complete = true
  assert.equal(verifyStepReceipt(current), false)
})

test('sandbox confirmation and verified completion each commit their matching evidence atomically', async t => {
  const { runner, root, path } = setup(t, (_, request) => {
    publish(root, request)
    const peer = new GisWorkflowStore(path)
    try {
      assert.equal(peer.getRunSnapshot(id).artifacts[0].publicationState, 'published')
      assert.equal(peer.db.prepare('SELECT step_status FROM workflow_step_receipts').get().step_status, 'published')
      assert.deepEqual(peer.listStepReceipts(id), [])
      assert.equal(peer.verifyRunReceiptChain(id), false)
    } finally { peer.close() }
    return result(request)
  })
  const { id, fence } = ready(runner)
  await runner.startRun(id, fence)
  runner.close()
  const reopened = new GisWorkflowStore(path)
  try {
    const step = reopened.getStepReceipt(id, 'list')
    assert.deepEqual(reopened.exportRunReceipts(id).receipts, [step])
    assert.equal(verifyStepReceipt(step), true)
    assert.equal(step.stepStatus, 'completed')
    assert.equal(step.paramsDigest, hash('{"random_seed":0,"verify":true}'))
    assert.deepEqual(step.outputArtifacts, [{ ...file, publicationState: 'published' }])
    assert.equal(step.metadata.callId, 'native-1')
    assert.equal(step.metadata.randomSeed, 0)
    assert.equal(step.metadata.imageDigest, 'sha256:' + hash('image'))
    assert.deepEqual(step.metadata.assetSnapshotDigests, [base.assetSnapshotDigest])
    assert.deepEqual(step.metadata.producerReceiptDigests, [hash('native')])
    assert.equal(verifyStepReceipt({ ...step, itemKey: 'changed' }), false)
    assert.equal(verifyStepReceipt({ ...step, metadata: { ...step.metadata, randomSeed: 5 } }), false)
  } finally { reopened.close() }
})

test('receipt insertion failure rolls back file settlement and leaves the intent recoverable', async t => {
  const { runner, root } = setup(t, (_, request) => {
    publish(root, request)
    return result(request)
  })
  const { id, fence } = ready(runner)
  runner.db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON workflow_step_receipts
    BEGIN SELECT RAISE(ABORT,'receipt refused'); END`)
  await assert.rejects(runner.startRun(id, fence), /receipt refused/)
  const interrupted = runner.getRunSnapshot(id)
  assert.equal(interrupted.artifacts[0].publicationState, 'intent_recorded')
  assert.ok(interrupted.run.publicationIntent)
  assert.equal(runner.reconcilePublicationIntents(id, fence), 'published')
  assert.deepEqual(runner.listStepReceipts(id), [])
})

test('a failed checkpoint cannot leave a completed receipt or producer claim', async t => {
  const { runner } = setup(t)
  const { id, fence } = ready(runner)
  runner.db.exec(`CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON workflow_nodes WHEN NEW.verified=1
    BEGIN SELECT RAISE(ABORT,'checkpoint refused'); END`)
  await assert.rejects(runner.startRun(id, fence), /checkpoint refused/)
  assert.deepEqual(runner.listStepReceipts(id), [])
  assert.deepEqual(runner.getRunSnapshot(id).artifacts, [])
})

test('input identity includes parent file content and excludes run IDs and call identities', async t => {
  let artifact = file
  const { runner } = setup(t, (_, request) => result(request, artifact))
  async function execute() {
    const { id, fence } = ready(runner, vector)
    await runner.startRun(id, fence)
    return runner.exportRunReceipts(id).receipts.at(-1)
  }
  const one = await execute()
  const two = await execute()
  assert.equal(one.inputDigest, two.inputDigest)
  assert.notEqual(one.receiptDigest, two.receiptDigest)
  artifact = { ...file, sha256: hash('edit') }
  const three = await execute()
  assert.notEqual(one.inputDigest, three.inputDigest)
  assert.equal(one.paramsDigest, three.paramsDigest)
})

test('SQLite receipt metadata redacts credentials in both manifest rows and inline CSV', async t => {
  const { runner } = setup(t)
  const markers = ['synthetic-key', 'synthetic-auth', 'synthetic-token']
  const note = 'survey, "north"\r\nsecond line'
  const table = {
    rows: [{ station: 'north', api_key: markers[0], note, Authorization: markers[1], accessToken: markers[2] }],
    csv: '\uFEFFstation,"api_key",note," Authorization ",accessToken\r\n' +
      `north,${markers[0]},"survey, ""north""\r\nsecond line",${markers[1]},${markers[2]}\r\n`,
  }
  const params = { dataType: 'string', value: 'survey', options: { sources: [table] } }
  const workflow = { ...base, nodes: [{ nodeId: 'source', kind: 'input', params }], edges: [] }
  const { id, fence } = ready(runner, workflow)
  await runner.startRun(id, fence)

  const stored = runner.db.prepare('SELECT metadata_json FROM workflow_step_receipts WHERE run_id=?').get(id).metadata_json
  const { dagDefinition, receipts: [step] } = runner.exportRunReceipts(id)
  assert.ok(verifyStepReceipt(step))
  assert.equal(step.paramsDigest, receiptHash(params))
  const expected = {
    rows: [{ station: 'north', api_key: '[redacted]', note, Authorization: '[redacted]', accessToken: '[redacted]' }],
    csv: '"station","api_key","note"," Authorization ","accessToken"\r\n' +
      '"north","[redacted]","survey, ""north""\r\nsecond line","[redacted]","[redacted]"\r\n',
  }
  assert.deepEqual(JSON.parse(stored).inputBindings.options.sources, [expected])
  assert.deepEqual(dagDefinition.nodes[0].params.options.sources, [expected])
  for (const marker of markers) {
    assert.equal(stored.includes(marker), false)
    assert.equal(JSON.stringify(dagDefinition).includes(marker), false)
  }
})

for (const format of ['csv', 'rows']) {
  test(format + ' batch receipts and summary keep an unused credential out of public data', async t => {
    const { runner } = setup(t, () => assert.fail('batch only uses built-in nodes'))
    const marker = 'synthetic-ledger-marker-' + format
    const survey = {
      columns: { station: 'string', resource: 'resource', api_key: 'resource' },
      inputs: { data: 'resource' },
      ...(format === 'csv' ? { csv: 'station,resource,api_key\nS1,asset:survey,' + marker }
        : { rows: [{ station: 'S1', resource: 'asset:survey', api_key: marker }] }),
    }
    const workflow = {
      ...base,
      nodes: [
        { nodeId: 'source', kind: 'input', params: { dataType: 'string[]', batch: { keyFields: ['station'], sources: { survey } } } },
        { nodeId: 'each', kind: 'fan_out', params: { dataType: 'string' } },
        { nodeId: 'collect', kind: 'output', params: { dataType: 'string[]' } },
      ],
      edges: [
        { edgeId: 'fan', fromNodeId: 'source', fromPort: 'output', toNodeId: 'each', toPort: 'input' },
        { edgeId: 'out', fromNodeId: 'each', fromPort: 'output', toNodeId: 'collect', toPort: 'input' },
      ],
    }
    const { id, fence } = ready(runner, workflow)
    assert.equal((await runner.startRun(id, fence)).run.state, 'completed')
    const stored = runner.db.prepare('SELECT item_key, metadata_json FROM workflow_step_receipts WHERE run_id=?').all(id)
    assert.equal(stored.length, 3)
    const bundle = runner.exportRunReceipts(id)
    assert.ok(bundle.receipts.every(verifyStepReceipt))
    assert.match(JSON.stringify(bundle.dagDefinition.nodes[0].params), /\[redacted\]/u)
    const report = runner.exportBatchSummary(id)
    assert.deepEqual(report.rows.map(row => row.dimensions), [{ station: 'S1' }])
    const documents = [JSON.stringify(stored), JSON.stringify(bundle), workflowBatchSummaryJson(report), workflowBatchSummaryCsv(report)]
    for (const document of documents) {
      assert.equal(document.includes(marker), false)
    }
  })
}

test('receipt claims and direct summary renderers mask credential dimensions and annotated bindings', t => {
  const { runner } = setup(t)
  const { id } = ready(runner)
  const { run } = runner.getRunSnapshot(id)
  const [plan] = compileGisWorkflowV2(base).nodePlans
  const marker = 'synthetic-claim-marker'
  const dimensions = { api_key: marker, station: 'S1' }
  const itemKey = JSON.stringify(dimensions)
  const publicKey = '{"api_key":"[redacted]","station":"S1"}'
  const bindings = {
    data: { sourceColumn: 'api_key', value: marker },
    sample: { slots: { band: { source: 'survey', field: 'api_key' } }, inputs: { band: marker, station: 'S1' } },
  }
  const claim = claimReceipt(runner.db, plan, {
    ...run, bindings, itemKey, attempt: 1, skippedBatchItems: [{ itemKey, code: 'BUSINESS_DATA_EMPTY' }],
  }, [])
  persistReceipt(runner.db, claim, [], { ports: {} })
  const stored = runner.db.prepare('SELECT item_key, metadata_json FROM workflow_step_receipts').get()
  assert.equal(stored.item_key, publicKey)
  assert.equal(stored.metadata_json.includes(marker), false)
  const [step] = runner.listStepReceipts(id)
  assert.ok(verifyStepReceipt(step))
  assert.deepEqual(step.metadata.skippedBatchItems, [{ itemKey: publicKey, code: 'BUSINESS_DATA_EMPTY' }])
  assert.equal(step.metadata.inputBindings.data, '[redacted]')
  assert.deepEqual(step.metadata.inputBindings.sample.inputs, { band: '[redacted]', station: 'S1' })

  const report = {
    runId: id, workflowId: base.workflowId, revision: 1, state: 'completed',
    counts: { total: 1, completed: 1, reused: 0, skipped_business_error: 0, failed: 0, aborted: 0 },
    rows: [{ itemKey, dimensions, status: 'completed', inputDigest: step.inputDigest, error: null, outputs: [], steps: [] }],
  }
  const json = workflowBatchSummaryJson(report)
  const csv = workflowBatchSummaryCsv(report)
  assert.equal(json.includes(marker) || csv.includes(marker), false)
  const [row] = JSON.parse(json).rows
  assert.equal(row.itemKey, publicKey)
  assert.deepEqual(row.dimensions, { api_key: '[redacted]', station: 'S1' })
  assert.match(csv, /\[redacted\]/u)
})

test('partial checkpoints remain readable without attesting the run or exporting a partial chain', async t => {
  const { runner } = setup(t)
  const { id, fence } = ready(runner, vector)
  const { run } = await runner.runSingleNode(id, 'source', fence)
  assert.equal(run.state, 'ready')
  assert.deepEqual(runner.listStepReceipts(id), [runner.getStepReceipt(id, 'source')])
  assert.equal(runner.verifyRunReceiptChain(id), false)
  assert.throws(() => runner.exportRunReceipts(id), WorkflowReceiptError)
  await runner.resumeRun(id, fence)
  assert.ok(runner.verifyRunReceiptChain(id))
  for (const state of ['ready', 'running', 'paused', 'failed', 'cancelled', 'awaiting_approval']) {
    runner.db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run(state, id)
    assert.equal(runner.verifyRunReceiptChain(id), false, state)
    assert.throws(() => runner.exportRunReceipts(id), WorkflowReceiptError)
  }
})

test('tampered payloads, absent parents and missing terminal receipts refuse the entire export', async t => {
  for (const sql of [
    "UPDATE workflow_step_receipts SET params_digest=lower(hex(zeroblob(32))) WHERE step_id='source'",
    "UPDATE workflow_step_receipts SET upstream_receipt_digests_json='[]' WHERE step_id='sink'",
    "UPDATE workflow_step_receipts SET metadata_json='{' WHERE step_id='repair'",
    "UPDATE workflow_nodes SET outputs_json='{}' WHERE node_id='repair'",
    "DELETE FROM workflow_step_receipts WHERE step_id='repair'",
    "DELETE FROM workflow_step_receipts WHERE step_id='sink'",
  ]) {
    const { runner } = setup(t)
    const { id, fence } = ready(runner, vector)
    await runner.startRun(id, fence)
    assert.ok(runner.verifyRunReceiptChain(id))
    runner.db.exec(sql)
    assert.equal(runner.verifyRunReceiptChain(id), false, sql)
    assert.throws(() => runner.exportRunReceipts(id), WorkflowReceiptError)
    runner.close()
  }
})

test('v2 migration preserves old checkpoints without attesting them and supports new runs after reopen', async t => {
  const { runner, path } = setup(t)
  const { id, fence } = ready(runner, vector)
  await runner.runSingleNode(id, 'source', fence)
  runner.db.exec(`
    DROP TABLE workflow_step_receipts;
    ALTER TABLE workflow_samples DROP COLUMN receipt_digest;
    ALTER TABLE workflow_nodes DROP COLUMN receipt_digest;
    PRAGMA user_version=2;
  `)
  runner.close()
  const upgraded = new GisWorkflowRunner(path, {}, (_, request) => result(request))
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 4)
    assert.equal(upgraded.getRunSnapshot(id).nodes[0].state, 'completed')
    assert.equal(upgraded.getStepReceipt(id, 'source'), undefined)
    assert.equal((await upgraded.resumeRun(id, fence)).run.state, 'ready')
    assert.throws(() => upgraded.exportRunReceipts(id), WorkflowReceiptError)
    assert.equal(upgraded.verifyRunReceiptChain(id), false)
    const fresh = ready(upgraded)
    await upgraded.startRun(fresh.id, fresh.fence)
    const second = new GisWorkflowStore(path)
    try { assert.ok(second.verifyRunReceiptChain(fresh.id)) } finally { second.close() }
  } finally { upgraded.close() }
})

test('reopened ledger exports over 20,000 executions and 16 MiB without a Session', async t => {
  const { runner, path } = setup(t)
  const items = Array.from({ length: 20_001 }, (_, i) => String(i))
  const workflow = {
    ...base, budget: { ...budget, maxFanOutItems: items.length },
    nodes: [
      { nodeId: 'input', kind: 'input', params: { dataType: 'string[]', items } },
      { nodeId: 'each', kind: 'fan_out', params: { dataType: 'string' } },
    ],
    edges: [{ edgeId: 'e', fromNodeId: 'input', fromPort: 'output', toNodeId: 'each', toPort: 'input' }],
  }
  const { id, fence } = ready(runner, workflow)
  const { run } = await runner.runSingleNode(id, 'input', fence)
  const parent = runner.getStepReceipt(id, 'input')
  const plan = compileGisWorkflowV2(workflow).nodePlans[1]
  // Batch the checkpoint fixture in one transaction to isolate ledger volume from scheduling and fsync costs.
  const sample = runner.db.prepare(`INSERT INTO workflow_samples
    (run_id,node_id,sample_id,sample_index,item_key,state,params_json,receipt_digest) VALUES(?,'each',?,?,?,'completed',?,?)`)
  runner.db.exec('BEGIN IMMEDIATE')
  for (const [index, item] of items.entries()) {
    const claim = claimReceipt(runner.db, plan, { ...run, bindings: {}, item, itemKey: item, attempt: index + 1 }, [parent])
    const digest = persistReceipt(runner.db, claim, [], { ports: {} })
    sample.run(id, item, index, item, JSON.stringify({ item, bindings: {} }), digest)
  }
  runner.db.prepare("UPDATE workflow_nodes SET state='completed',verified=1,attempt=? WHERE node_id='each'").run(items.length)
  runner.db.exec("UPDATE workflow_runs SET state='completed'; COMMIT")
  runner.close()
  const reopened = new GisWorkflowStore(path)
  try {
    const { receipts } = reopened.exportRunReceipts(id)
    assert.equal(receipts.length, items.length + 1)
    assert.ok(Buffer.byteLength(JSON.stringify(receipts)) > 16 * 2 ** 20)
    assert.deepEqual(receipts.at(-1), reopened.getStepReceipt(id, 'each', '20000'))
    assert.deepEqual(receipts.at(-1).upstreamReceiptDigests, [parent.receiptDigest])
  } finally { reopened.close() }
})
