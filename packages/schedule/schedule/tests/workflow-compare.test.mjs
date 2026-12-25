/** Read-only, receipt-backed comparisons over the current SQLite checkpoints. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { extensionFixture } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { workflowComparisonCsv, workflowComparisonJson } from '../src/workflow-compare.ts'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'
import { persistReceipt, receiptHash } from '../src/workflow-receipts.ts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { GisWorkflowStore } from '../src/workflow-store.ts'

const sessionId = 'comparison-session'
const hash = 'a'.repeat(64)
const metric = (value, overrides = {}) => ({
  name: 'rmse', dataset: 'coast', split: 'holdout', definition: 'Root mean squared error', unit: 'm',
  formulaVersion: '1', sourceField: 'scores.rmse', readbackHash: hash, sources: ['value'], value, ...overrides,
})
const workflow = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'metrics', name: 'Measurements', revision: 1, assetSnapshotDigest: 'none',
  budget: { maxNodes: 8, maxFanOutItems: 4, maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false },
  nodes: [{ nodeId: 'measure', kind: 'tool', toolName: 'gis.asset.list', params: { verify: true } }], edges: [],
}

function setup(t, withExtension = false) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-compare-'))
  let extensions
  if (withExtension) {
    const fixture = extensionFixture(root)
    fixture.activate(fixture.install())
    extensions = fixture.extensions
  }
  const path = join(root, 'runs.sqlite')
  const inputs = new Map()
  const runner = new GisWorkflowRunner(path, { session: { header: { cwd: root } } }, (_, request) => {
    const { verifiedFacts, offset } = inputs.get(request.runId)
    const nodeFingerprint = request.compiled.nodePlans.find(plan => plan.node.nodeId === request.nodeId).nodeFingerprint
    const batch = request.batch && JSON.parse(request.batch.itemKey)
    const n = batch && batch.scene + offset
    const value = batch ? { value: { n } } : {}
    const facts = typeof verifiedFacts === 'function' ? verifiedFacts(n, batch) : verifiedFacts
    return { nodeFingerprint, callId: 'measure', verified: true, verifiedFacts: facts, artifacts: [], value }
  }, extensions)
  const store = new GisWorkflowStore(path, extensions)
  t.after(() => {
    store.close()
    runner.close()
    rmSync(root, { recursive: true, force: true })
  })
  async function complete(verifiedFacts, { draft = workflow, owner = sessionId, offset = 0 } = {}) {
    const prepared = (await runner.prepareWorkflow(draft, { workspaceRoot: root })).workflow
    const runId = runner.createRun(prepared, owner)
    inputs.set(runId, { verifiedFacts, offset })
    const { run, fence } = runner.getRunSnapshot(runId)
    runner.approveRun(runId, { ...run, ...fence, approvedBy: 'reviewer' })
    const result = await runner.startRun(runId, runner.acquireLease(runId, 'comparison-test', fence))
    assert.equal(result.run.state, 'completed')
    return runId
  }
  return { root, path, complete, store, writer: runner.db, runner }
}

function forkCheckpoint(writer, step, executionSeq, verifiedFacts) {
  const { receiptDigest, outputArtifacts, stepStatus, ...claim } = step
  const { outputs_json } = writer.prepare('SELECT outputs_json FROM workflow_nodes WHERE run_id=? AND node_id=?')
    .get(step.runId, step.stepId)
  return persistReceipt(writer, { ...claim, executionSeq, revision: step.revision + 1, attempt: step.attempt + 1 }, [],
    { ports: JSON.parse(outputs_json), result: undefined, verifiedFacts })
}

function pointTo(writer, runId, digest, facts) {
  writer.prepare('UPDATE workflow_nodes SET receipt_digest=?,verified_facts_json=? WHERE run_id=? AND node_id=?')
    .run(digest, JSON.stringify(facts), runId, 'measure')
}

const readings = report => report.rows[0].cells.map(cell => [cell.observations[0]?.value, cell.delta])

test('run and draft readbacks project admitted parameters against their own edges and preserve approval checks', async t => {
  const ctx = new Context()
  const root = mkdtempSync(join(tmpdir(), 'workflow-parameters-'))
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
      rmSync(root, { recursive: true, force: true })
    }
  })
  const agent = { id: sessionId, model: { current: () => ({ model: 'test' }) } }
  const parameters = { type: 'object', required: ['input', 'distance_m'], properties: {
    input: { type: 'string' }, distance_m: { type: 'number', default: 5 }, mode: { type: 'string', const: 'planar' },
    options: { type: 'object', properties: { cap: { type: 'string', enum: ['flat', 'round'] } } },
  } }
  const admissions = t.mock.fn(async () => () => true)
  ctx.provide('agents', { get: id => id === sessionId ? agent : undefined, withInitiator: (_, fn) => fn() })
  ctx.provide('gisAgentPlanning', {})
  ctx.provide('gisPluginActivation', { workflowAdmission: admissions })
  ctx.provide('tools', {
    async resolve() { return { dispose() {} } },
    executable: name => name === 'vector.buffer' ? { parameters } : undefined,
  })
  await ctx.plugin(GisWorkflowDagHost, { databasePath: join(root, 'runs.sqlite') })
  const host = ctx.gisWorkflowDag
  const endpoint = name => {
    const marker = remoteMethods(host).find(({ method, exportName }) => (exportName ?? method) === name)
    assert.ok(marker, `Missing Remote endpoint ${name}`)
    return host[marker.method].bind(host)
  }
  const getRunSnapshot = endpoint('getRunSnapshot')
  const validateDraft = endpoint('validateDraft')
  const crs = { declaredCrs: 'EPSG:26918', declaredUnit: 'meter' }
  const original = { ...workflow, nodes: [
    { nodeId: 'parcels', kind: 'input', ...crs, params: { dataType: 'vector', path: 'parcels.gpkg' } },
    { nodeId: 'buffer', kind: 'tool', ...crs, toolName: 'vector.buffer', params: { distance_m: 5, output: 'buffer.gpkg' } },
  ], edges: [{ edgeId: 'buffer', fromNodeId: 'parcels', fromPort: 'output', toNodeId: 'buffer', toPort: 'input' }] }
  const { run, fence } = await host.createRun(sessionId, { workflow: original })
  const request = { runId: run.runId, ...fence }
  const next = structuredClone(original)
  next.edges = []
  next.nodes[1].params.input = 'other.gpkg'
  const draft = { ...request, workflow: next }
  const refused = code => error => error.code === 'gis-workflow/refused' && error.details.code === code
  await assert.rejects(getRunSnapshot('another-session', run.runId), refused('RUN_NOT_FOUND'))
  for (const counter of Object.keys(fence)) {
    await assert.rejects(validateDraft(sessionId, { ...draft, [counter]: fence[counter] + 1 }),
      refused('STALE_REVISION_OR_LEASE'))
  }
  assert.equal(admissions.mock.callCount(), 0)

  const snapshot = await getRunSnapshot(sessionId, run.runId)
  const preview = await validateDraft(sessionId, draft)
  const fields = reply => reply.ports.find(port => port.nodeId === 'buffer').parameterFields
  const expected = [
    { name: 'input', type: 'string', required: true, wired: true, frozen: false },
    { name: 'distance_m', type: 'number', required: true, wired: false, frozen: false, default: 5 },
    { name: 'mode', type: 'string', required: false, wired: false, frozen: true, const: 'planar' },
    { name: 'options', type: 'object', required: false, wired: false, frozen: false,
      constraints: { properties: parameters.properties.options.properties } },
  ]
  assert.deepEqual(fields(snapshot), expected)
  assert.deepEqual(fields(preview), [{ ...expected[0], wired: false }, ...expected.slice(1)])
  assert.notEqual(preview.graphDigest, snapshot.run.graphDigest)
  assert.deepEqual(snapshot.fence, fence)
  assert.equal(admissions.mock.callCount(), 2)

  const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = snapshot.run
  const digests = { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest }
  assert.throws(() => host.approveRun(sessionId, { ...request, ...digests, graphDigest: preview.graphDigest }),
    refused('APPROVAL_DIGEST_MISMATCH'))
  for (const key of Object.keys(digests)) {
    assert.throws(() => host.approveRun(sessionId, { ...request, ...digests, [key]: hash }), refused('APPROVAL_DIGEST_MISMATCH'))
  }
  const approved = host.approveRun(sessionId, { ...request, ...digests })
  assert.equal(approved.run.state, 'ready')
  assert.deepEqual(approved.fence, fence)
})

test('Session-owned summary and evidence read checkpoints and receipt history without a full snapshot', async t => {
  const ctx = new Context()
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
    }
  })
  const { root, path, complete, runner, writer } = setup(t)
  const facts = [metric(8)]
  const runId = await complete(facts)
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  ctx.provide('agents', { get() { assert.fail('Readback must not activate a Session') } })
  ctx.provide('gisAgentPlanning', {})
  await ctx.plugin(GisWorkflowDagHost, { databasePath: path })
  const host = ctx.gisWorkflowDag
  t.mock.method(host.store, 'getRunSnapshot', () => assert.fail('Light reads must not load a snapshot'))
  const refused = code => error => error.code === 'gis-workflow/refused' && error.details.code === code
  assert.throws(() => host.getRunSummary('another-session', runId), refused('RUN_NOT_FOUND'))
  assert.throws(() => host.listNodeEvidence('another-session', runId, 'measure'), refused('RUN_NOT_FOUND'))
  assert.throws(() => host.listNodeEvidence('another-session', runId, 'measure', { scope: 'history' }), refused('RUN_NOT_FOUND'))
  assert.throws(() => host.listNodeEvidence(sessionId, runId, 'unknown'), refused('NODE_NOT_READY'))
  assert.throws(() => host.listNodeEvidence(sessionId, runId, 'measure', { limit: 101 }), refused('INVALID_WORKFLOW_REQUEST'))
  const original = runner.getStepReceipt(runId, 'measure')
  const first = host.getRunSummary(sessionId, runId)
  assert.equal(first.state, 'completed')
  assert.equal(first.queued, false)
  const page = host.listNodeEvidence(sessionId, runId, 'measure')
  assert.deepEqual(page.items.map(({ status, receiptDigest, verifiedFacts }) => ({ status, receiptDigest, verifiedFacts })), [
    { status: 'current', receiptDigest: original.receiptDigest, verifiedFacts: facts },
  ])
  assert.equal(page.nextOffset, null)
  assert.equal(host.listNodeEvidence(sessionId, runId, 'measure', { offset: 1 }).version, page.version)

  const { receiptDigest, stepStatus, outputArtifacts, ...body } = original
  const claim = { ...body, executionSeq: 2, attempt: body.attempt + 1 }
  const published = persistReceipt(writer, claim, [])
  const pending = host.getRunSummary(sessionId, runId)
  const history = host.listNodeEvidence(sessionId, runId, 'measure', { scope: 'history', limit: 1 })
  assert.deepEqual(history.items.map(item => [item.status, item.receiptDigest]), [['incomplete', published]])
  const completed = persistReceipt(writer, claim, [], { ports: {}, result: undefined, verifiedFacts: facts })
  const settled = host.getRunSummary(sessionId, runId)
  assert.notEqual(settled.version, pending.version)
  assert.equal(settled.revision, pending.revision)
  assert.equal(settled.leaseGeneration, pending.leaseGeneration)
  const newer = host.listNodeEvidence(sessionId, runId, 'measure', { scope: 'history', limit: 1 })
  assert.notEqual(newer.version, history.version)
  assert.deepEqual(newer.items.map(item => [item.status, item.receiptDigest]), [['historical', completed]])

  const corrupt = persistReceipt(writer, { ...claim, executionSeq: 3 }, [])
  writer.prepare("UPDATE workflow_step_receipts SET metadata_json='{}' WHERE receipt_digest=?").run(corrupt)
  const corruptPage = host.listNodeEvidence(sessionId, runId, 'measure', { scope: 'history', limit: 1 })
  assert.deepEqual(corruptPage.items, [{ status: 'verification_failed', executionSeq: 3 }])
  assert.equal(corruptPage.nextOffset, 1)
  const older = host.listNodeEvidence(sessionId, runId, 'measure', { scope: 'history', offset: corruptPage.nextOffset, limit: 1 })
  assert.equal(older.version, corruptPage.version)
  assert.equal(older.items[0].receiptDigest, completed)

  pointTo(writer, runId, receiptDigest, [metric(9)])
  assert.throws(() => host.listNodeEvidence(sessionId, runId, 'measure'), refused('INVALID_STEP_RECEIPT'))
})

test('one read snapshot retains current cross-run checkpoints through a concurrent commit', async t => {
  const { complete, store, runner, writer } = setup(t)
  const first = await complete([metric(8)])
  const second = await complete([metric(12)])
  const baseline = runner.getStepReceipt(first, 'measure')
  const previous = runner.getStepReceipt(second, 'measure')
  forkCheckpoint(writer, baseline, 10, [metric(999)])
  writer.prepare('UPDATE workflow_runs SET revision=revision+1 WHERE run_id=?').run(first)
  writer.exec('BEGIN IMMEDIATE')
  const transient = forkCheckpoint(writer, previous, 9, [metric(888)])
  pointTo(writer, second, transient, [metric(888)])
  writer.exec('ROLLBACK')

  const statements = []
  const exec = store.db.exec.bind(store.db)
  store.db.exec = sql => { statements.push(sql); return exec(sql) }
  const prepare = store.db.prepare.bind(store.db)
  let committed = false
  store.db.prepare = sql => {
    const statement = prepare(sql)
    if (!sql.startsWith('SELECT session_id')) return statement
    const get = statement.get.bind(statement)
    statement.get = (...args) => {
      const owner = get(...args)
      assert.equal(store.db.isTransaction, true)
      if (!committed) {
        writer.exec('BEGIN IMMEDIATE')
        const future = forkCheckpoint(writer, previous, 11, [metric(25)])
        pointTo(writer, second, future, [metric(25)])
        writer.exec('COMMIT')
        committed = true
      }
      return owner
    }
    return statement
  }
  const report = store.compareRuns(sessionId, [first, second])
  assert.deepEqual(statements, ['BEGIN', 'COMMIT'])
  assert.ok(committed)
  assert.deepEqual(readings(report), [[8, null], [12, 4]])
  assert.equal(report.rows[0].cells[0].observations[0].receiptDigest, baseline.receiptDigest)
  assert.equal(report.rows[0].cells[1].observations[0].receiptDigest, previous.receiptDigest)
  assert.deepEqual(readings(store.compareRuns(sessionId, [first, second])), [[8, null], [25, 17]])
  assert.equal(writer.prepare('PRAGMA user_version').get().user_version, 4)
})

test('facts modified independently of the linked receipt cause the entire read to fail', async t => {
  const { complete, store, writer, runner } = setup(t)
  const first = await complete([metric(8)])
  const second = await complete([metric(12)])
  const original = runner.getStepReceipt(second, 'measure')
  pointTo(writer, second, original.receiptDigest, [metric(100)])
  assert.throws(() => store.compareRuns(sessionId, [first, second]), { code: 'INVALID_STEP_RECEIPT' })
  assert.equal(store.db.isTransaction, false)
  pointTo(writer, second, original.receiptDigest, [metric(12)])
  // The receipt still self-verifies after modifying its facts digest and recomputing the receipt digest.
  const { receiptDigest, ...body } = original
  body.metadata.verifiedFactsDigest = receiptHash([metric(30)])
  const forged = receiptHash(body)
  writer.prepare('UPDATE workflow_step_receipts SET metadata_json=?, receipt_digest=? WHERE receipt_digest=?')
    .run(JSON.stringify(body.metadata), forged, receiptDigest)
  pointTo(writer, second, forged, [metric(12)])
  assert.throws(() => store.compareRuns(sessionId, [first, second]), { code: 'INVALID_STEP_RECEIPT' })
  assert.equal(store.db.isTransaction, false)
})

test('unverified and unscoped checkpoints are excluded, and all runs must belong to the caller', async t => {
  const { complete, store, writer } = setup(t)
  const first = await complete([metric(5)])
  const { dataset, split, ...legacy } = metric(7)
  const second = await complete([legacy])
  const third = await complete([metric(55)])
  const fourth = await complete([metric(44)], { owner: 'another-session' })
  writer.prepare('UPDATE workflow_nodes SET verified=0 WHERE run_id=?').run(third)
  assert.deepEqual(readings(store.compareRuns(sessionId, [first, second, third])), [[5, null], [undefined, null], [undefined, null]])
  assert.throws(() => store.compareRuns(sessionId, [first, fourth]), { code: 'RUN_NOT_FOUND' })
})

test('comparison separates differences in every metric dimension and avoids deltas for ambiguous observations', async t => {
  const { complete, store } = setup(t)
  const first = await complete([metric(8), metric(1, { name: 'duplicate' }), metric(2, { name: 'duplicate' })])
  const second = await complete([
    metric(12), metric(77, { dataset: 'mountains' }), metric(77, { split: 'train' }), metric(77, { unit: 'cm' }),
    metric(77, { formulaVersion: '2' }), metric(77, { definition: 'Alternative error definition' }), metric(5, { name: 'duplicate' }),
  ])
  const { rows } = store.compareRuns(sessionId, [first, second])
  const aligned = rows.filter(row => row.metric === 'rmse')
  assert.equal(aligned.length, 6)
  assert.ok(aligned.every(row => row.incompatible))
  assert.deepEqual(aligned.map(({ cells }) => cells[1].delta), [4, null, null, null, null, null])
  assert.deepEqual(aligned.map(({ cells }) => cells.map(cell => cell.observations.length)), [[1, 1], ...Array(5).fill([0, 1])])
  const duplicate = rows.find(row => row.metric === 'duplicate')
  assert.deepEqual(duplicate.cells.map(cell => cell.observations.length), [2, 1])
  assert.equal(duplicate.cells[1].delta, null)
})

const batchMetric = (n, overrides = {}) => metric(n, { sourceField: 'n', ...overrides })
const draft = (secondSplit = 'holdout') => ({ ...workflow, nodes: [
  { nodeId: 'data', kind: 'input', params: { dataType: 'workspace-file[]', batch: {
    keyFields: ['dataset', 'split', 'scene'], sources: { files: {
      columns: { dataset: 'string', split: 'string', scene: 'integer', path: 'path' }, inputs: { input: 'path' },
      rows: [1, 2].map(scene => ({ dataset: 'coast', split: scene === 1 ? 'holdout' : secondSplit, scene, path: `${scene}.nc` })),
    } },
  } } },
  { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } },
  { nodeId: 'measure', kind: 'tool', toolName: 'gis_extension_run_operator', params: { capability_tag: 'measure', params: { scale: 1 } } },
  { nodeId: 'stats', kind: 'reduce', params: { strategy: 'numeric-summary', strategyVersion: 2, valueField: 'n' } },
], edges: [['data', 'each', 'output'], ['each', 'measure', 'output'], ['measure', 'stats', 'value']].map(
  ([fromNodeId, toNodeId, fromPort]) => ({ edgeId: fromNodeId, fromNodeId, fromPort, toNodeId, toPort: 'input' })) })

test('node and sample snapshots retain the dimensions covered by each receipt digest', async t => {
  const { root, complete, store } = setup(t, true)
  for (const scene of [1, 2]) writeFileSync(join(root, `${scene}.nc`), String(scene))
  const scalar = await complete([metric(7)])
  const batch = await complete(n => [batchMetric(n)], { draft: draft() })
  const node = store.getRunSnapshot(scalar).nodes[0]
  const samples = store.getRunSnapshot(batch).samples.filter(sample => sample.nodeId === 'measure')
  assert.equal(samples.length, 2)
  for (const item of [node, ...samples]) {
    const step = store.getStepReceipt(item.runId, item.nodeId, item.itemKey)
    const [fact] = item.verifiedFacts
    assert.deepEqual([fact.dataset, fact.split], ['coast', 'holdout'])
    assert.equal(receiptHash(item.verifiedFacts), step.metadata.verifiedFactsDigest)
  }
})

test('reduce comparison separates parent units, definitions, names and formula versions', async t => {
  const { root, complete, store } = setup(t, true)
  for (const scene of [1, 2]) writeFileSync(join(root, `${scene}.nc`), String(scene))
  const single = draft()
  single.nodes[0].params.batch.sources.files.rows.pop()
  const ids = []
  for (const overrides of [{}, { unit: 'cm' }, { definition: 'Other error' }, { name: 'bias' }, { formulaVersion: '2' }]) {
    ids.push(await complete(n => [batchMetric(n, overrides)], { draft: single, offset: overrides.unit ? 99 : 0 }))
  }
  const means = store.compareRuns(sessionId, ids).rows.filter(row => row.metric === 'mean')
  assert.equal(means.length, ids.length)
  assert.deepEqual(means.slice(0, 2).map((row, i) => [row.unit, row.cells[i].observations[0].value]), [['m', 1], ['cm', 100]])
  assert.ok(means.every(row => row.incompatible && row.cells.every(cell => cell.delta === null)))
  assert.ok(ids.every(id => store.verifyRunReceiptChain(id)))
})

test('missing, mixed, ambiguous and unrelated parent facts cannot establish comparable statistics', async t => {
  const { root, complete, store } = setup(t, true)
  for (const scene of [1, 2]) writeFileSync(join(root, `${scene}.nc`), String(scene))
  for (const other of [[], [metric(2)], [batchMetric(3)], [batchMetric(2), batchMetric(2)],
    ...[{ unit: 'cm' }, { definition: 'Other' }, { formulaVersion: '2' }, { name: 'bias' }, { split: 'train' }]
      .map(change => [batchMetric(2, change)])]) {
    const runId = await complete(n => n === 1 ? [batchMetric(n)] : other, { draft: draft() })
    assert.equal(store.getStepReceipt(runId, 'stats').metadata.reduce.parentMetric, undefined)
    assert.ok(store.compareRuns(sessionId, [runId]).rows.every(row => row.metric !== 'mean'))
  }
})

test('reduce comparison reads frozen summaries with explicit homogeneous dimensions in the receipt keys', async t => {
  const { root, complete, store, runner } = setup(t, true)
  for (const scene of [1, 2]) writeFileSync(join(root, `${scene}.nc`), String(scene))
  const first = await complete(n => [batchMetric(n)], { draft: draft() })
  const second = await complete(n => [batchMetric(n)], { draft: draft(), offset: 10 })
  const mixed = await complete(n => [batchMetric(n)], { draft: draft('train') })
  const step = runner.getStepReceipt(first, 'stats')
  const frozen = runner.getRunSnapshot(first).nodes.find(node => node.nodeId === 'stats').verifiedFacts
  assert.equal(step.metadata.verifiedFactsDigest, receiptHash(frozen))
  const rows = store.compareRuns(sessionId, [first, second, mixed]).rows
  const { dataset, split, metric: name, definition, unit, formulaVersion, cells } = rows.find(row => row.metric === 'mean')
  assert.deepEqual([dataset, split, name, definition, unit, formulaVersion], [
    'coast', 'holdout', 'mean', 'numeric-summary.n.mean (rmse: Root mean squared error)', 'm', '1+numeric-summary@2',
  ])
  assert.equal(cells[0].observations[0].readbackHash, step.metadata.outputsDigest)
  assert.equal(cells[0].observations[0].sourceField, 'summary.mean')
  assert.deepEqual(cells.map(cell => [cell.observations[0]?.value, cell.delta]), [[1.5, null], [11.5, 10], [undefined, null]])
  assert.deepEqual(rows.filter(row => row.metric === 'median').map(row => row.cells[1].delta), [10])
  assert.equal(rows.find(row => row.metric === 'rmse').cells[0].observations.length, 2)
  assert.equal(runner.exportBatchSummary(first).counts.completed, 2)
  runner.db.prepare("UPDATE workflow_samples SET state='pending' WHERE run_id=? AND node_id='measure' AND sample_index=0")
    .run(second)
  const stale = store.compareRuns(sessionId, [first, second]).rows.find(row => row.metric === 'mean')
  assert.deepEqual(stale.cells[1].observations, [])
  assert.equal(stale.cells[1].delta, null)
})

test('Remote comparison and JSON/CSV exports preserve each group after redaction and guard spreadsheet formulas', async t => {
  const ctx = new Context()
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
    }
  })
  const { root, path, complete } = setup(t)
  const malicious = ['=cmd', '+cmd', '-cmd', '@cmd', '\u2003=cmd', '\u0085+cmd', '\u0001cmd', '\tcmd']
  const privateLabels = ['source:/private/field-data', 'source:C:\\private\\field-data', 'file:///private/field-data',
    'token=SYNTHETIC_ONLY', 'SECRET = SYNTHETIC_ONLY', 'password=SYNTHETIC_ONLY', 'apikey=SYNTHETIC_ONLY',
    'Authorization: SYNTHETIC_ONLY', 'Bearer SYNTHETIC_ONLY']
  const first = await complete([
    ...privateLabels.map(dataset => metric(1, { dataset, sourceField: dataset, definition: dataset })),
    ...malicious.map(dataset => metric(1, { dataset })),
    metric(2, { dataset: '/var/private/alpha.gpkg', definition: 'From (C:\\Users\\operator\\holdout.csv)' }),
    metric(3, { dataset: '/var/private/bravo.gpkg', definition: 'From (C:\\Users\\operator\\holdout.csv)' }),
    metric(5, { dataset: '@/opt/private-dataset' }),
    metric(4, { dataset: 'coast', sourceField: './sensitive/readback' }),
  ])
  const second = await complete([metric(-2)])
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  ctx.provide('agents', { get() { assert.fail('Read-only comparison must not activate a Session') } })
  ctx.provide('gisAgentPlanning', {})
  await ctx.plugin(GisWorkflowDagHost, { databasePath: path })
  const host = ctx.gisWorkflowDag
  const report = host.compareRuns(sessionId, [first, second])
  function assertStringKeys(value) {
    if (value && typeof value === 'object') {
      assert.equal(Object.getOwnPropertySymbols(value).length, 0)
      Object.values(value).forEach(assertStringKeys)
    }
  }
  assertStringKeys(report)
  assert.throws(() => host.compareRuns(sessionId, [first, first]))
  const json = host.exportRunComparison(sessionId, [first, second], 'json')
  const csv = host.exportRunComparison(sessionId, [first, second], 'csv')
  assert.equal(json, workflowComparisonJson(report))
  assert.equal(csv, workflowComparisonCsv(report))
  assert.deepEqual(JSON.parse(json), report)
  for (const output of [json, csv]) assert.doesNotMatch(output, /field-data|SYNTHETIC_ONLY|\/var\/private|holdout\.csv|sensitive\/readback|\/opt\/private-dataset/u)
  const hidden = report.rows.filter(row => row.dataset === '[redacted]')
  assert.equal(hidden.length, privateLabels.length + 3)
  assert.equal(new Set(hidden.map(row => row.group)).size, hidden.length)
  assert.ok(hidden.every(row => row.cells[1].delta === null))
  const records = [...csvTableRecords(csv)].map(({ cells }) => cells)
  for (const cell of malicious) assert.ok(records.some(row => row[1] === "'" + cell), JSON.stringify(cell))
  assert.ok(records.some(row => row[9] === "'-2" && row[10] === "'-6"))
})
