/** Research crate membership, reproducibility facts and publication refusals. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { reduceWorkflowItems, WorkflowValidationError } from '@deepseek-ai/dsh-gis-agent-planning'
import { csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import {
  GisWorkflowRunner, GisWorkflowStore, verifyStepReceipt, workflowBatchSummaryCsv, workflowBatchSummaryJson,
} from '@deepseek-ai/dsh-schedule'
import { receiptHash, reductionDigest, reductionFacts } from '../../../schedule/schedule/src/workflow-receipts.ts'
import { exportResearchRoCrate } from '../src/index.ts'
import { runResearchRoCrate } from '../src/ro-crate.ts'
import { pdf, png, seal, svg, unzip, workerTransaction } from './zip-fixture.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const run = { runId: 'research-run', workflowId: 'netcdf-chart', revision: 2, state: 'completed', dagDigest: sha('DAG') }
const itemKey = '{"year":2025}'
const extensionSnapshot = {
  extension_id: 'research-operator', kind: 'operator', snapshot_id: sha('snapshot'), manifest_sha256: sha('manifest'),
  image_profile: 'sci',
}
const environment = {
  imageDigest: 'sha256:' + sha('gis-oci-sci:v9'), randomSeed: 0, assetSnapshotDigests: [sha('assets')], extensionSnapshot,
}
const source = (path, bytes, sizeBytes = bytes.length) => ({
  path, sha256: sha(bytes), sizeBytes, publicationState: 'published',
})
function step(executionSeq, fields = {}) {
  const { metadata, ...rest } = fields
  return seal({
    runId: run.runId, revision: run.revision, dagDigest: run.dagDigest,
    stepId: 'step-' + executionSeq, itemKey, executionSeq, attempt: 1, toolName: 'map.statistics.chart',
    stepStatus: 'completed', inputDigest: sha('input ' + executionSeq), paramsDigest: sha('params ' + executionSeq),
    upstreamReceiptDigests: [], outputArtifacts: [],
    metadata: {
      nodeFingerprint: sha('fingerprint ' + executionSeq), leaseGeneration: 1, callId: null, producerReceiptDigests: [],
      outputsDigest: null, verifiedFactsDigest: null, extensionSnapshot: null, assetSnapshotDigests: [],
      imageDigest: null, randomSeed: null, batchInputDigest: sha('batch input'), ...metadata,
    },
    ...rest,
  })
}

async function workspace(t, receipts) {
  const root = await mkdtemp(join(tmpdir(), 'gis-research-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const destination = join(root, 'research.zip')
  const session = { id: 'owner', header: { cwd: root } }
  const context = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root, sessionId: 'owner' }) },
    workspaceFiles: { async stat(scope, path) {
      assert.deepEqual(scope, { sessionId: 'owner', workspaceRoot: root })
      const info = await stat(path, { bigint: true })
      return { absolutePath: path, bytes: Number(info.size), version: String(info.mtimeNs) }
    } },
  }
  const settings = { python: '/usr/bin/python3', workspaceRoot: root, maxSourceBytes: 512 * 2 ** 20, timeoutMs: 30000 }
  const env = { bundle: { ...run, receipts }, loads: 0, root, destination, context, settings }
  const request = {
    runId: run.runId, session, output: 'research.zip', signal: new AbortController().signal, verifyStep: verifyStepReceipt,
    host: { exportRunReceipts(sessionId, runId) {
      assert.equal(sessionId, session.id)
      assert.equal(runId, run.runId)
      env.loads++
      return env.bundle
    } },
  }
  return Object.assign(env, {
    request,
    export: runner => runResearchRoCrate(context, settings, request, runner ?? workerTransaction),
  })
}

function summary(steps, key = itemKey, dimensions = { year: 2025 }) {
  const rows = steps.map(receipt => ({
    nodeId: receipt.stepId, receiptDigest: receipt.receiptDigest, status: 'completed', error: null,
    outputs: receipt.outputArtifacts.map(output => ({ path: output.path, receiptDigest: receipt.receiptDigest })),
  }))
  const report = {
    ...run, counts: { total: 1, completed: 1, reused: 0, skipped_business_error: 0, failed: 0, aborted: 0 },
    rows: [{ itemKey: key, dimensions, status: 'completed', error: null, inputDigest: sha('batch input'),
      outputs: rows.flatMap(row => row.outputs), steps: rows }],
  }
  return { json: workflowBatchSummaryJson(report), csv: workflowBatchSummaryCsv(report) }
}

function fields(node) {
  return Object.fromEntries(node.additionalProperty.map(property => [property.name, property.value]))
}

async function refused(env, code) {
  await assert.rejects(env.export(), { code })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
}

const businessSkip = 'BUSINESS_DATA_EMPTY'
const key = scene => JSON.stringify({ scene })
const observation = (itemKey, value) => ({ itemKey, value, sampled: false, truncated: false })

function reductionStep(parents, skipped = [], digests = parents.map(parent => parent.receiptDigest)) {
  const params = { strategy: 'numeric-summary', strategyVersion: 2,
    skipPolicy: { skipBusinessErrors: [businessSkip], allowAllSkipped: false } }
  const source = { params, fanOutNodeId: 'each', batchNodeId: 'batch', parentNodeId: 'measure', fromPort: 'value' }
  const completed = parents.map((parent, index) => observation(parent.itemKey, index * 8 + 1))
  const outputs = reduceWorkflowItems(params, { completed, skipped })
  return step(parents.length + 1, {
    stepId: 'aggregate', itemKey: '', toolName: null, upstreamReceiptDigests: digests,
    inputDigest: reductionDigest(source, completed, skipped, digests), paramsDigest: receiptHash(params),
    metadata: { reduce: { ...source, outputs }, collectedFrom: source.parentNodeId, skippedBatchItems: skipped,
      outputsDigest: receiptHash(outputs), verifiedFactsDigest: receiptHash(reductionFacts(outputs)) },
  })
}

test('inline reduction links keyed observations, skipped evidence and port-specific downstream results', async t => {
  const inputFiles = [{ path: 'deleted.nc', sha256: sha('frozen input'), sizeBytes: 12, evidence: 'recorded-at-execution' }]
  const parents = ['a', 'c'].map((scene, i) => step(i + 1, {
    stepId: 'measure', itemKey: key(scene), toolName: 'gis_format_decode', metadata: { inputFiles },
  }))
  const skipped = [{ itemKey: key('b'), code: businessSkip }]
  const reduce = reductionStep(parents, skipped)
  assert(verifyStepReceipt(reduce))
  const { outputs } = reduce.metadata.reduce
  const figure = step(4, { stepId: 'figure', itemKey: '', upstreamReceiptDigests: [reduce.receiptDigest],
    metadata: { inputBindings: { chart: outputs.chart } }, outputArtifacts: [source('chart.png', png)] })
  const table = step(5, { stepId: 'table', itemKey: '', toolName: null, upstreamReceiptDigests: [reduce.receiptDigest] })
  const delivery = step(6, { stepId: 'delivery', itemKey: '', toolName: null, upstreamReceiptDigests: [figure.receiptDigest] })
  const env = await workspace(t, [...parents, reduce, figure, table, delivery])
  env.bundle.dagDefinition = { nodes: [], edges: [
    { fromNodeId: 'aggregate', fromPort: 'chart', toNodeId: 'figure', toPort: 'chart' },
    { fromNodeId: 'aggregate', fromPort: 'table', toNodeId: 'table', toPort: 'input' },
  ].map((edge, i) => ({ ...edge, edgeId: 'edge-' + i })) }
  await writeFile(join(env.root, 'chart.png'), png)
  await env.export()
  const archive = unzip(env.destination)
  assert.deepEqual(JSON.parse(archive.get('receipts/dag-receipts.json')).receipts, env.bundle.receipts)
  const metadata = JSON.parse(archive.get('ro-crate-metadata.json'))
  assert.equal(metadata['@context'], 'https://w3id.org/ro/crate/1.1/context')
  const graph = new Map(metadata['@graph'].map(entity => [entity['@id'], entity]))
  const action = receipt => graph.get('#step-' + receipt.receiptDigest)
  const resolve = refs => refs.map(ref => graph.get(ref['@id']))
  assert.deepEqual(resolve(action(reduce).isBasedOn), parents.map(action))
  const inputs = resolve(action(reduce).object)
  assert.deepEqual(inputs.map(entity => JSON.parse(entity.text)), outputs.table.rows.filter(row => row.status === 'completed'))
  for (const [index, parent] of parents.entries()) {
    assert.deepEqual(resolve(action(parent).result), [inputs[index]])
    assert.equal(fields(inputs[index]).receiptDigest, parent.receiptDigest)
    const [file] = resolve(action(parent).object)
    assert.equal(file.name, 'deleted.nc')
    assert.equal(fields(file).hashEvidence, 'recorded-at-execution')
  }
  assert.deepEqual(fields(action(reduce)).skippedBatchItems, skipped)
  const results = new Map(resolve(action(reduce).result).map(entity => [fields(entity).port, entity]))
  assert.deepEqual(Object.fromEntries([...results].map(([port, entity]) => [port, JSON.parse(entity.text)])), outputs)
  assert.deepEqual(resolve(action(figure).isBasedOn), [action(reduce)])
  assert.deepEqual(resolve(action(figure).object), [results.get('chart')])
  assert.deepEqual(resolve(action(table).object), [results.get('table')])
  assert.deepEqual(resolve(action(delivery).isBasedOn), [action(figure)])
  assert.deepEqual(action(delivery).object, action(figure).result)
  assert(archive.has(action(figure).result[0]['@id']))
})

test('a sealed reduction with swapped keyed parent links is refused', async t => {
  const parents = ['a', 'b'].map((scene, i) => step(i + 1, { stepId: 'measure', itemKey: key(scene) }))
  const reduce = reductionStep(parents, [], parents.map(parent => parent.receiptDigest).reverse())
  assert(verifyStepReceipt(reduce))
  await refused(await workspace(t, [...parents, reduce]), 'DAG_PARENT_CHAIN_INVALID')
})

test('research with a reduction refuses a source without a frozen identity', async t => {
  const parents = [step(1, { stepId: 'measure', itemKey: key('a'), metadata: { inputBindings: { input: 'unrecorded.nc' } } })]
  const env = await workspace(t, [...parents, reductionStep(parents)])
  env.bundle.dagDefinition = { nodes: [], edges: [] }
  await writeFile(join(env.root, 'unrecorded.nc'), 'present but never fingerprinted by the workflow')
  await assert.rejects(env.export(() => assert.fail('staged a run with incomplete source evidence')), {
    code: 'GIS_DELIVERY_RO_CRATE_EXTERNAL', message: /frozen digest and size/,
  })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})

test('pre-flight refuses oversized inline reduction bytes before staging', async t => {
  const parents = [step(1, { stepId: 'measure', itemKey: key('a') })]
  const oversized = Array.from({ length: 500 }, (_, i) => ({
    itemKey: key('b' + String(i).padStart(3, '0') + '界'.repeat(350)), code: businessSkip,
  }))
  const reduce = reductionStep(parents, oversized)
  assert(verifyStepReceipt(reduce))
  const env = await workspace(t, [...parents, reduce])
  await assert.rejects(env.export(() => assert.fail('staged oversized inline results')), {
    code: 'GIS_DELIVERY_MANIFEST_LIMIT', message: /512 KiB/,
  })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})

test('pre-flight applies the 512 KiB limit to the assembled JSON-LD before writing ZIP bytes', async t => {
  const env = await workspace(t, [step(1)])
  env.bundle.dagDefinition = { edges: [], nodes: [{
    kind: 'tool', nodeId: 'step-1', params: { description: '界'.repeat(90_000) }, inputPorts: [],
  }] }
  assert(Buffer.byteLength(JSON.stringify(env.bundle)) < 512 * 2 ** 10)
  let planned = false
  await assert.rejects(env.export(async (_spec, signal, inspect) => {
    planned = true
    return inspect({ signal, run: () => assert.fail('started ZIP assembly with oversized JSON-LD') })
  }), { code: 'GIS_DELIVERY_MANIFEST_LIMIT', message: /512 KiB/ })
  assert(planned)
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})

test('pre-flight counts generated documents toward the 64-file ZIP limit', async t => {
  const files = Array.from({ length: 63 }, (_, i) => source('chart-' + i + '.png', png))
  const env = await workspace(t, [step(1, { outputArtifacts: files })])
  await assert.rejects(env.export(() => assert.fail('staged too many files')), {
    code: 'GIS_DELIVERY_DAG_FILE_COUNT', message: /64 files/,
  })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
  const permitted = files.slice(0, 62)
  env.bundle.receipts = [step(1, { outputArtifacts: permitted })]
  await Promise.all(permitted.map(({ path }) => writeFile(join(env.root, path), png)))
  await env.export()
  assert.equal(unzip(env.destination).size, 64)
})

test('pre-flight includes generated files and ZIP headers in the 32 MiB limit', async t => {
  const files = Array.from({ length: 4 }, (_, i) => source('chart-' + i + '.png', png, 8 * 2 ** 20))
  const env = await workspace(t, [step(1, { outputArtifacts: files })])
  await assert.rejects(env.export(() => assert.fail('staged an oversized ZIP')), {
    code: 'GIS_DELIVERY_OPERATION_LIMIT', message: /32 MiB/,
  })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})

async function literalRun(t, env, record) {
  const database = join(env.root, 'ledger.sqlite')
  const params = { input: 'file.tif', band: 2, options: { scale: 0.25, apiKey: 'private-value', cache: join(env.root, 'cache') } }
  const workflow = {
    schemaVersion: 'gis-workflow.v2', workflowId: 'inspect', name: 'Raster inspection', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxNodes: 2, maxWallClockSec: 30, maxCpuThreads: 2, maxRamMiB: 256, allowGpu: false, maxFanOutItems: 1 },
    nodes: [
      { nodeId: 'inspect', kind: 'tool', toolName: 'raster.inspect', declaredCrs: 'EPSG:32654', declaredUnit: 'meter', params },
      { nodeId: 'report', kind: 'output', params: { dataType: 'raster-descriptor' } },
    ],
    edges: [{ edgeId: 'out', fromNodeId: 'inspect', fromPort: 'result', toNodeId: 'report', toPort: 'input' }],
  }
  const original = Buffer.from('original raster bytes')
  await writeFile(join(env.root, params.input), original)
  const runner = new GisWorkflowRunner(database, {}, (_, request) => {
    if (record) request.onInputSnapshot(params.input, sha(original), original.length)
    return { nodeFingerprint: request.compiled.nodePlans[0].nodeFingerprint, callId: 'inspect', verified: true,
      value: { result: { bands: 2 } }, verifiedFacts: [], artifacts: [] }
  })
  t.after(() => runner.close())
  const id = runner.createRun(workflow, env.request.session.id)
  const snapshot = runner.getRunSnapshot(id)
  runner.approveRun(id, { ...snapshot.run, ...snapshot.fence, approvedBy: 'reviewer' })
  const fence = runner.acquireLease(id, 'host', snapshot.fence)
  await runner.startRun(id, fence)
  env.request.runId = id
  env.request.host = { exportRunReceipts: (session, runId) => runner.exportRunReceipts(runId, session) }
  return { original, workflow, database, fence, id, runner }
}

for (const record of [true, false]) {
  const evidence = record ? 'recorded-at-execution' : 'measured-at-export'
  test('literal TIFF input has portable reproducibility metadata and ' + evidence + ' evidence', async t => {
    const env = await workspace(t, [])
    const { original, workflow } = await literalRun(t, env, record)
    const replacement = Buffer.from('changed after execution')
    await writeFile(join(env.root, 'file.tif'), replacement)
    const result = await env.export()
    assert.deepEqual(result.inputs, [])
    const files = unzip(env.destination)
    assert.deepEqual([...files.keys()], ['receipts/dag-receipts.json', 'ro-crate-metadata.json'])
    for (const contents of files.values()) {
      for (const privateValue of [env.root, 'private-value', original, replacement]) assert.equal(contents.includes(privateValue), false)
    }
    const bundle = JSON.parse(files.get('receipts/dag-receipts.json'))
    const [step] = bundle.receipts
    assert.ok(verifyStepReceipt(step))
    assert.deepEqual(step.metadata.inputBindings, { input: 'file.tif' })
    const graph = new Map(JSON.parse(files.get('ro-crate-metadata.json'))['@graph'].map(entity => [entity['@id'], entity]))
    const definition = fields(graph.get('./')).dagDefinition
    assert.deepEqual(definition, bundle.dagDefinition)
    assert.deepEqual(definition.edges, workflow.edges)
    assert.equal(definition.nodes[0].toolName, 'raster.inspect')
    const action = graph.get('#step-' + step.receiptDigest)
    const params = { input: 'file.tif', band: 2, options: { scale: 0.25, apiKey: '[redacted]', cache: '[redacted]' } }
    assert.deepEqual(definition.nodes[0].params, params)
    assert.deepEqual(fields(action).params, params)
    assert.equal(action.object.length, 1)
    const file = graph.get(action.object[0]['@id'])
    const expected = record ? original : replacement
    assert.equal(file.name, 'file.tif')
    assert.equal(file.contentSize, String(expected.length))
    assert.equal(fields(file).sha256, sha(expected))
    assert.equal(fields(file).hashEvidence, evidence)
  })
}

test('a peer revision after ZIP readback and sandbox validation prevents the final publish decision', async t => {
  const env = await workspace(t, [])
  const { database, workflow, id, fence, runner } = await literalRun(t, env, true)
  const peer = new GisWorkflowStore(database)
  t.after(() => peer.close())
  const validated = Promise.withResolvers()
  const revised = Promise.withResolvers()
  const delivery = env.export((spec, signal, inspect) => workerTransaction(spec, signal, async task => {
    const result = await inspect(task)
    validated.resolve()
    await revised.promise
    return result
  }))
  await Promise.race([validated.promise, delivery])
  try {
    peer.updateWorkflowRevision(id, workflow, fence)
  } finally {
    revised.resolve()
  }
  await assert.rejects(delivery, { code: 'INVALID_STEP_RECEIPT' })
  assert.equal(runner.getRunSnapshot(id).run.revision, 2)
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})

test('conflicting frozen inputs for one workspace path refuse publication', async t => {
  const inputFiles = [{ path: 'input.tif', sha256: sha('first'), sizeBytes: 5, evidence: 'recorded-at-execution' }]
  const env = await workspace(t, [step(1, { metadata: { inputFiles } }), step(2, { metadata: {
    inputFiles: [{ ...inputFiles[0], sha256: sha('other') }],
  } })])
  await refused(env, 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH')
})

test('RO-Crate redacts manifest and CSV credentials from older checked receipts and the DAG definition', async t => {
  const markers = ['synthetic-password', 'synthetic-secret', 'synthetic-credential', 'synthetic-malformed']
  const note = 'plot, "east"\r\nsecond line'
  const raw = {
    batch: { sources: {
      manifest: { rows: [{ plot: 'east', password: markers[0], note, client_secret: markers[1], credential: markers[2] }] },
      csv: { csv: 'plot,password,note,client_secret,credential\r\n' +
        `east,${markers[0]},"plot, ""east""\r\nsecond line",${markers[1]},${markers[2]}\r\n` },
    } },
    nested: [{ csv: `plot,password\r\neast,"${markers[3]}` }],
  }
  const expected = {
    batch: { sources: {
      manifest: { rows: [{ plot: 'east', password: '[redacted]', note, client_secret: '[redacted]', credential: '[redacted]' }] },
      csv: { csv: '"plot","password","note","client_secret","credential"\r\n' +
        '"east","[redacted]","plot, ""east""\r\nsecond line","[redacted]","[redacted]"\r\n' },
    } },
    nested: [{ csv: '[redacted]' }],
  }
  const original = step(1, { metadata: { inputBindings: raw } })
  const env = await workspace(t, [original])
  const node = { nodeId: original.stepId, kind: 'tool', toolName: original.toolName, params: raw, inputPorts: [] }
  env.bundle.dagDefinition = { nodes: [node], edges: [] }
  const originalBundle = structuredClone(env.bundle)
  assert.ok(verifyStepReceipt(original))
  await env.export()
  assert.deepEqual(env.bundle, originalBundle)

  const files = unzip(env.destination)
  for (const contents of files.values()) {
    for (const marker of markers) assert.equal(contents.includes(marker), false)
  }
  const archived = JSON.parse(files.get('receipts/dag-receipts.json'))
  assert.equal(archived.receipts[0].receiptDigest, original.receiptDigest)
  assert.deepEqual(archived.receipts[0].metadata.inputBindings, expected)
  assert.deepEqual(archived.dagDefinition.nodes[0].params, expected)
  const graph = new Map(JSON.parse(files.get('ro-crate-metadata.json'))['@graph'].map(node => [node['@id'], node]))
  assert.deepEqual(fields(graph.get('./')).dagDefinition, archived.dagDefinition)
  assert.deepEqual(fields(graph.get('#step-' + original.receiptDigest)).params, expected)
})

function credentialBatch(format, marker) {
  const table = {
    columns: { station: 'string', resource: 'resource', api_key: 'resource' },
    inputs: { data: 'resource' },
    ...(format === 'csv' ? { csv: 'station,resource,api_key\nS1,asset:survey,' + marker }
      : { rows: [{ station: 'S1', resource: 'asset:survey', api_key: marker }] }),
  }
  return { keyFields: ['station'], sources: { survey: table } }
}

function batchWorkflow(batch) {
  return {
    schemaVersion: 'gis-workflow.v2', workflowId: 'survey', name: 'Survey', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxNodes: 3, maxWallClockSec: 30, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 1 },
    nodes: [
      { nodeId: 'source', kind: 'input', params: { dataType: 'string[]', batch } },
      { nodeId: 'each', kind: 'fan_out', params: { dataType: 'string' } },
      { nodeId: 'collect', kind: 'output', params: { dataType: 'string[]' } },
    ],
    edges: [
      { edgeId: 'fan', fromNodeId: 'source', fromPort: 'output', toNodeId: 'each', toPort: 'input' },
      { edgeId: 'out', fromNodeId: 'each', fromPort: 'output', toNodeId: 'collect', toPort: 'input' },
    ],
  }
}

function batchLedger(t, env) {
  const runner = new GisWorkflowRunner(join(env.root, 'batch.sqlite'), {}, () => assert.fail('batch only uses built-in nodes'))
  t.after(() => runner.close())
  return runner
}

function archivedBatch(env, marker) {
  const files = unzip(env.destination)
  assert.deepEqual([...files.keys()].sort(), [
    'receipts/dag-receipts.json', 'ro-crate-metadata.json', 'tables/batch-summary.csv', 'tables/batch-summary.json',
  ])
  for (const [name, bytes] of files) assert.equal(bytes.includes(marker), false, name)
  return {
    bundle: JSON.parse(files.get('receipts/dag-receipts.json')),
    graph: new Map(JSON.parse(files.get('ro-crate-metadata.json'))['@graph'].map(entity => [entity['@id'], entity])),
    report: JSON.parse(files.get('tables/batch-summary.json')),
    csv: files.get('tables/batch-summary.csv').toString(),
  }
}

for (const format of ['csv', 'rows']) {
  test(format + ' batch runs through SQLite and exports unused credentials as redacted source values', async t => {
    const marker = 'synthetic-crate-unused-' + format
    const env = await workspace(t, [])
    const runner = batchLedger(t, env)
    const id = runner.createRun(batchWorkflow(credentialBatch(format, marker)), env.request.session.id)
    const { run, fence } = runner.getRunSnapshot(id)
    runner.approveRun(id, { ...run, ...fence, approvedBy: 'reviewer' })
    assert.equal((await runner.startRun(id, runner.acquireLease(id, 'host', fence))).run.state, 'completed')
    const records = runner.db.prepare('SELECT metadata_json, item_key FROM workflow_step_receipts WHERE run_id=?').all(id)
    assert.equal(records.length, 3)
    assert.equal(JSON.stringify(records).includes(marker), false)
    env.request.runId = id
    env.request.host = { exportRunReceipts: (session, runId) => runner.exportRunReceipts(runId, session) }
    const report = runner.exportBatchSummary(id, env.request.session.id)
    env.request.batchSummary = { json: workflowBatchSummaryJson(report), csv: workflowBatchSummaryCsv(report) }
    await env.export()

    const archived = archivedBatch(env, marker)
    const { survey } = archived.bundle.dagDefinition.nodes[0].params.batch.sources
    if (format === 'csv') assert.match(survey.csv, /"S1","asset:survey","\[redacted\]"/u)
    else assert.deepEqual(survey.rows, [{ station: 'S1', resource: 'asset:survey', api_key: '[redacted]' }])
    const collect = archived.bundle.receipts.find(receipt => receipt.stepId === 'collect')
    assert.match(JSON.stringify(fields(archived.graph.get('#step-' + collect.receiptDigest)).params), /asset:survey/u)
    assert.equal(archived.report.rows[0].itemKey, '{"station":"S1"}')
  })

  test(format + ' batch masks renamed historical credential bindings with and without a DAG definition', async t => {
    const marker = 'synthetic-crate-bound-' + format
    const key = '{"station":"S1"}'
    const batch = credentialBatch(format, marker)
    const table = batch.sources.survey
    table.inputs.data = 'api_key'
    const [header, row] = format === 'csv' ? [...csvTableRecords(table.csv)].map(record => record.cells) : []
    const bound = { data: format === 'csv' ? row[header.indexOf(table.inputs.data)] : table.rows[0][table.inputs.data] }
    assert.equal(bound.data, marker)
    const input = step(1, { stepId: 'source', itemKey: '', toolName: null })
    const unverified = { path: marker + '.nc', sha256: sha(marker), sizeBytes: marker.length }
    const sample = step(2, { stepId: 'each', itemKey: key, toolName: null, upstreamReceiptDigests: [input.receiptDigest],
      metadata: { batchSource: 'source', inputBindings: { input: bound, unverified } } })
    const collect = step(3, { stepId: 'collect', itemKey: '', toolName: null, upstreamReceiptDigests: [sample.receiptDigest],
      metadata: { collectedFrom: sample.stepId, inputBindings: { input: [bound] } } })
    const raw = { path: 'survey.tif', sha256: sha('recorded input'), sizeBytes: 12, evidence: 'recorded-at-execution' }
    const output = source('survey.zarr', 'recorded output')
    const inspect = step(4, { stepId: 'inspect', outputArtifacts: [output],
      metadata: { inputFiles: [raw], inputBindings: { source: raw.path, band: 2 } } })
    const receipts = [input, sample, collect, inspect]
    const verifiedDigests = receipts.map(receipt => receipt.receiptDigest)
    const env = await workspace(t, receipts)
    const runner = batchLedger(t, env)
    const workflow = batchWorkflow(batch)
    assert.throws(() => runner.createRun(workflow, env.request.session.id), WorkflowValidationError)
    assert.equal(runner.db.prepare('SELECT count(*) AS count FROM workflow_step_receipts').get().count, 0)
    env.request.batchSummary = summary([sample], key, { station: 'S1' })

    env.bundle.dagDefinition = {
      nodes: [...workflow.nodes.map(node => ({ ...node, inputPorts: [] })),
        { nodeId: 'inspect', kind: 'tool', toolName: inspect.toolName, params: {}, inputPorts: [] }],
      edges: workflow.edges,
    }
    for (const hasDefinition of [true, false]) {
      if (!hasDefinition) delete env.bundle.dagDefinition
      assert.ok(env.bundle.receipts.every(verifyStepReceipt))
      assert.deepEqual((await env.export()).inputs, [])

      const { bundle, graph } = archivedBatch(env, marker)
      assert.equal(Object.hasOwn(bundle, 'dagDefinition'), hasDefinition)
      assert.deepEqual(bundle.receipts.map(receipt => receipt.receiptDigest), verifiedDigests)
      const archived = bundle.receipts.find(receipt => receipt.stepId === 'collect')
      const params = fields(graph.get('#step-' + collect.receiptDigest)).params
      if (hasDefinition) {
        assert.deepEqual(archived.metadata.inputBindings, { input: '[redacted]' })
        assert.deepEqual(params, { dataType: 'string[]', input: '[redacted]' })
      } else {
        for (const receipt of bundle.receipts.slice(1)) assert.equal(receipt.metadata.inputBindings, '[redacted]')
        assert.equal(params, undefined)
      }
      assert.deepEqual(env.bundle.receipts[2].metadata.inputBindings, { input: [{ data: marker }] })
      assert.ok(env.bundle.receipts.every(verifyStepReceipt))
      const action = graph.get('#step-' + inspect.receiptDigest)
      const [externalInput] = action.object.map(ref => graph.get(ref['@id']))
      const [externalOutput] = action.result.map(ref => graph.get(ref['@id']))
      for (const [file, evidence] of [[externalInput, raw], [externalOutput, output]]) {
        assert.equal(file.name, evidence.path)
        assert.equal(file.contentSize, String(evidence.sizeBytes))
        assert.equal(fields(file).sha256, evidence.sha256)
        assert.equal(fields(file).hashEvidence, 'recorded-at-execution')
      }
      await rm(env.destination)
    }
  })

  test(format + ' batch refuses credential keys and output templates and masks historical keys in all archive documents', async t => {
    const marker = 'synthetic-crate-key-' + format
    const publicKey = '{"api_key":"[redacted]","station":"S1"}'
    const originalKey = JSON.stringify({ api_key: marker, station: 'S1' })
    const sample = step(1, { stepId: 'each', itemKey: originalKey, metadata: {
      inputBindings: { data: { sourceColumn: 'api_key', value: marker }, station: 'S1' },
    } })
    const env = await workspace(t, [sample])
    const runner = batchLedger(t, env)
    const batch = credentialBatch(format, marker)
    const workflow = batchWorkflow(batch)
    assert.throws(() => runner.createRun(batchWorkflow({ ...batch, outputs: { file: '{survey.api_key}.nc' } }), 'owner'),
      WorkflowValidationError)
    batch.keyFields.push('api_key')
    assert.throws(() => runner.createRun(workflow, 'owner'), WorkflowValidationError)
    env.bundle.dagDefinition = { nodes: workflow.nodes.map(node => ({ ...node, inputPorts: [] })), edges: workflow.edges }
    // Simulate a summary rendered before the scheduler had credential-aware formatters.
    const historical = summary([sample], JSON.stringify({ historicKey: marker, station: 'S1' }), { historicKey: marker, station: 'S1' })
    env.request.batchSummary = { json: historical.json.replaceAll('historicKey', 'api_key'),
      csv: historical.csv.replaceAll('historicKey', 'api_key') }
    assert.ok(env.request.batchSummary.json.includes(marker) && env.request.batchSummary.csv.includes(marker))
    assert.ok(verifyStepReceipt(sample))
    await env.export()

    const { bundle, graph, report, csv } = archivedBatch(env, marker)
    assert.equal(bundle.receipts[0].itemKey, publicKey)
    assert.equal(bundle.receipts[0].receiptDigest, sample.receiptDigest)
    assert.deepEqual(bundle.receipts[0].metadata.inputBindings, { data: '[redacted]', station: 'S1' })
    const action = fields(graph.get('#step-' + sample.receiptDigest))
    assert.equal(action.itemKey, publicKey)
    assert.equal(action.params.data, '[redacted]')
    assert.deepEqual(report.rows[0].dimensions, { api_key: '[redacted]', station: 'S1' })
    assert.equal(report.rows[0].itemKey, publicKey)
    assert.ok(csv.includes(publicKey.replaceAll('"', '""')))
  })
}

test('additional scientific decoder suffixes stay outside the ZIP with digest and byte evidence', async t => {
  const formats = new Map([
    ['raw.CDF', 'application/x-netcdf'], ['raw.he5', 'application/x-hdf5'], ['raw.ZARR.ZIP', 'application/zip'],
    ['raw.cog', 'image/tiff'], ['raw.cog.tif', 'image/tiff'], ['raw.cog.tiff', 'image/tiff'],
    ['raw.geoparquet', 'application/vnd.apache.parquet'],
  ])
  const recorded = source('decoded.geoparquet', 'recorded GeoParquet bytes')
  const decode = step(1, {
    toolName: 'gis_format_decode', outputArtifacts: [recorded], metadata: { inputBindings: { inputs: [...formats.keys()] } },
  })
  const env = await workspace(t, [decode])
  env.bundle.dagDefinition = { nodes: [], edges: [] }
  for (const path of formats.keys()) await writeFile(join(env.root, path), 'content of ' + path)
  assert.deepEqual((await env.export()).inputs, [])
  const files = unzip(env.destination)
  assert.deepEqual([...files.keys()], ['receipts/dag-receipts.json', 'ro-crate-metadata.json'])
  const graph = JSON.parse(files.get('ro-crate-metadata.json'))['@graph']
  for (const [path, mediaType] of formats) {
    const file = graph.find(node => node.name === path)
    assert.equal(file.encodingFormat, mediaType)
    assert.equal(file.contentSize, String(Buffer.byteLength('content of ' + path)))
    assert.equal(fields(file).sha256, sha('content of ' + path))
    assert.equal(fields(file).hashEvidence, 'measured-at-export')
  }
  const output = graph.find(node => node.name === recorded.path)
  assert.equal(fields(output).sha256, recorded.sha256)
  assert.equal(fields(output).hashEvidence, 'recorded-at-execution')
})

test('RO-Crate describes delivered charts and tables, offline datasets and the complete checked receipt chain', async t => {
  const raw = Buffer.from('NetCDF bytes observed through an input binding')
  const raster = { ...source('decoded.tif', 'huge decoded raster'), sizeBytes: 31 * 2 ** 30 }
  const decode = step(1, { toolName: 'gis_format_decode', metadata: { inputBindings: { input_path: 'raw.nc' } },
    outputArtifacts: [raster] })
  const chartFiles = [['view.png', png], ['curve.svg', svg], ['chart.pdf', pdf()]]
  const chart = step(2, { upstreamReceiptDigests: [decode.receiptDigest], metadata: {
    ...environment, inputBindings: { source: { kind: 'artifact_ref', path: raster.path, sha256: raster.sha256 } },
  }, outputArtifacts: chartFiles.map(([path, bytes]) => source(path, bytes)) })
  const quality = step(3, { toolName: 'dataset.schema_validate', upstreamReceiptDigests: [chart.receiptDigest],
    outputArtifacts: [source('summary.json', '{"dimensions":"checked"}')] })
  const env = await workspace(t, [decode, chart, quality])
  env.bundle.dagDefinition = { nodes: [], edges: [] }
  env.request.batchSummary = summary([decode, chart, quality])
  for (const [path, bytes] of [...chartFiles, ['summary.json', '{"dimensions":"checked"}'], ['raw.nc', raw]]) {
    await writeFile(join(env.root, path), bytes)
  }
  const result = await env.export((spec, signal, inspect) => {
    assert.deepEqual(spec.inputs.map(input => input.path), ['view.png', 'curve.svg', 'chart.pdf', 'summary.json'])
    assert(spec.outputBytes < 32 * 2 ** 20)
    return workerTransaction(spec, signal, inspect)
  })
  assert.equal(env.loads, 4)
  assert.equal(result.version, 'ro-crate-v1')
  assert.equal(result.manifest.mediaType, 'application/ld+json')
  const content = unzip(env.destination)
  assert.deepEqual([...content.keys()], [
    'charts/artifact-001.png', 'charts/artifact-002.svg', 'charts/artifact-003.pdf', 'reports/artifact-004.json',
    'tables/batch-summary.json', 'tables/batch-summary.csv', 'receipts/dag-receipts.json', 'ro-crate-metadata.json',
  ])
  assert.equal(content.get('tables/batch-summary.json').toString(), env.request.batchSummary.json)
  assert.equal(content.get('tables/batch-summary.csv').toString(), env.request.batchSummary.csv)
  assert.deepEqual(JSON.parse(content.get('receipts/dag-receipts.json')), env.bundle)
  const metadata = JSON.parse(content.get('ro-crate-metadata.json'))
  assert.equal(metadata['@context'], 'https://w3id.org/ro/crate/1.1/context')
  const graph = new Map(metadata['@graph'].map(node => [node['@id'], node]))
  assert.deepEqual(graph.get('ro-crate-metadata.json').about, { '@id': './' })
  const root = graph.get('./')
  assert.equal(root['@type'], 'Dataset')
  assert.deepEqual(fields(root), { ...run, dagDefinition: env.bundle.dagDefinition, receiptCount: 3 })
  const external = root.hasPart.slice(-2).map(part => graph.get(part['@id']))
  assert.deepEqual(external.map(node => node.name), ['decoded.tif', 'raw.nc'])
  assert.equal(external[0].encodingFormat, 'image/tiff')
  assert.equal(external[0].contentSize, String(raster.sizeBytes))
  assert.deepEqual(fields(external[0]), { workspacePath: raster.path, sha256: raster.sha256, hashEvidence: 'recorded-at-execution',
    receiptDigest: [decode.receiptDigest, chart.receiptDigest] })
  assert.equal(external[1].encodingFormat, 'application/x-netcdf')
  assert.equal(external[1].contentSize, String(raw.length))
  assert.deepEqual(fields(external[1]), { workspacePath: 'raw.nc', sha256: sha(raw), hashEvidence: 'measured-at-export',
    receiptDigest: [decode.receiptDigest] })
  const action = graph.get('#step-' + chart.receiptDigest)
  assert.equal(action['@type'], 'CreateAction')
  assert.deepEqual(action.isBasedOn, [{ '@id': '#step-' + decode.receiptDigest }])
  assert.deepEqual(action.object, [{ '@id': external[0]['@id'] }])
  for (const key of ['inputDigest', 'paramsDigest', 'receiptDigest', 'upstreamReceiptDigests', 'executionSeq']) {
    assert.deepEqual(fields(action)[key], chart[key])
  }
  for (const key of ['batchInputDigest', 'nodeFingerprint', 'randomSeed', 'imageDigest', 'assetSnapshotDigests']) {
    assert.deepEqual(fields(action)[key], chart.metadata[key])
  }
  const software = action.instrument.map(ref => graph.get(ref['@id']))
  assert(software.some(entity => entity.identifier === environment.imageDigest))
  assert.deepEqual(fields(software.find(entity => entity.name === extensionSnapshot.extension_id)), extensionSnapshot)
  assert.equal(result.manifestSha256, sha(content.get('ro-crate-metadata.json')))
  assert.deepEqual(root.hasPart.slice(0, -2).map(ref => ref['@id']), result.members.map(member => member.packagePath))
  for (const member of result.members) {
    const file = content.get(member.packagePath)
    assert.equal(sha(file), member.sha256)
    assert.equal(fields(graph.get(member.packagePath)).sha256, member.sha256)
    assert.equal(file.length, member.sizeBytes)
    assert.equal(file.includes(raw), false)
  }
})

test('metadata-only crate excludes an external Zarr dataset with recorded evidence', async t => {
  const env = await workspace(t, [step(1, {
    outputArtifacts: [{ ...source('data.zarr', 'published directory checksum'), sizeBytes: 1024 }],
  })])
  const result = await env.export()
  assert.equal(result.inputs.length, 0)
  assert.deepEqual([...unzip(env.destination).keys()], ['receipts/dag-receipts.json', 'ro-crate-metadata.json'])
})

test('incomplete, tampered and drifting Host receipts cannot publish', async t => {
  const chart = step(1, { outputArtifacts: [source('chart.svg', svg)] })
  const env = await workspace(t, [chart])
  env.bundle.state = 'running'
  await assert.rejects(exportResearchRoCrate(env.context, env.settings, env.request), { code: 'DAG_RUN_INCOMPLETE' })
  env.bundle.state = 'completed'
  env.bundle.receipts = [{ ...chart, paramsDigest: sha('tampered') }]
  await refused(env, 'DAG_RECEIPT_INVALID')
  env.bundle.receipts = [chart]
  await writeFile(join(env.root, 'chart.svg'), svg)
  const load = env.request.host.exportRunReceipts
  const started = env.loads
  env.request.host.exportRunReceipts = (...args) => {
    if (env.loads === started + 2) env.bundle = { ...env.bundle, revision: env.bundle.revision + 1 }
    return load(...args)
  }
  await refused(env, 'GIS_DELIVERY_DAG_RUN_CHANGED')
  assert.equal(env.loads, started + 3)
})

test('research refuses changed, oversized, empty, linked or malformed files and unsafe locators', async t => {
  const env = await workspace(t, [step(1, { outputArtifacts: [source('chart.svg', svg)] })])
  await writeFile(join(env.root, 'chart.svg'), Buffer.alloc(svg.length, 32))
  await refused(env, 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH')
  await rm(join(env.root, 'chart.svg'))
  await writeFile(join(env.root, 'target.svg'), svg)
  await symlink('target.svg', join(env.root, 'chart.svg'))
  await refused(env, 'GIS_DELIVERY_PATH')
  await rm(join(env.root, 'chart.svg'))
  await writeFile(join(env.root, 'chart.svg'), '')
  env.bundle.receipts = [step(1, { outputArtifacts: [source('chart.svg', svg, null)] })]
  await refused(env, 'GIS_DELIVERY_FILE_LIMIT')
  await truncate(join(env.root, 'chart.svg'), 8 * 2 ** 20 + 1)
  await refused(env, 'GIS_DELIVERY_FILE_LIMIT')
  const malformed = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')
  await writeFile(join(env.root, 'chart.svg'), malformed)
  env.bundle.receipts = [step(1, { outputArtifacts: [source('chart.svg', malformed)] })]
  await refused(env, 'GIS_DELIVERY_ZIP_INVALID')
  for (const [path, code] of [['../external.nc', 'PATH'], ['/external.tif', 'PATH'], ['chart.svg.exe', 'DAG_FORMAT']]) {
    env.bundle.receipts = [step(1, { outputArtifacts: [source(path, svg)] })]
    await refused(env, 'GIS_DELIVERY_' + code)
  }
  await symlink('target.svg', join(env.root, 'raw.nc'))
  env.bundle.receipts = [step(1, { metadata: { inputBindings: { source: 'raw.nc' } } })]
  env.bundle.dagDefinition = { nodes: [], edges: [] }
  await refused(env, 'GIS_DELIVERY_RO_CRATE_EXTERNAL')
  await rm(join(env.root, 'raw.nc'))
  await writeFile(join(env.root, 'raw.nc'), 'different bytes')
  env.bundle.receipts = [step(1, { metadata: {
    inputBindings: { source: { path: 'raw.nc', sha256: sha('execution bytes') } },
  } })]
  await refused(env, 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH')
})

test('refuses excessive archive bytes and mismatched scheduler summary documents', async t => {
  const chart = step(1, { outputArtifacts: Array.from({ length: 5 }, (_, index) => source('chart-' + index + '.png', png, null)) })
  const env = await workspace(t, [chart])
  for (const { path } of chart.outputArtifacts) {
    await writeFile(join(env.root, path), '')
    await truncate(join(env.root, path), 8 * 2 ** 20)
  }
  await refused(env, 'GIS_DELIVERY_OPERATION_LIMIT')
  env.bundle.receipts = [step(1, { outputArtifacts: [] })]
  env.request.batchSummary = { ...summary(env.bundle.receipts), json: ' '.repeat(512 * 2 ** 10 + 1) }
  await refused(env, 'GIS_DELIVERY_MANIFEST_LIMIT')
  const report = summary(env.bundle.receipts)
  env.request.batchSummary = { ...report, csv: report.csv.replace('"sample"', '"totals"') }
  await refused(env, 'GIS_DELIVERY_ZIP_INVALID')
})

test('the worker independently refuses heavy data inserted into the research member list', async t => {
  const env = await workspace(t, [step(1, { outputArtifacts: [source('chart.png', png)] })])
  await writeFile(join(env.root, 'chart.png'), png)
  await assert.rejects(env.export((spec, signal, inspect) => workerTransaction(spec, signal, task => inspect({
    ...task,
    run(job) {
      const entries = job.entries.map(row => ({ ...row, packagePath: 'charts/artifact-001.tif' }))
      return task.run({ ...job, entries })
    },
  }))), { code: 'GIS_DELIVERY_ZIP_INVALID' })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
})
