/** Keyed table execution and lossless workflow references. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { compileGisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { runWorkflowNode } from '../../../gis/agent-planning/src/workflow-execution.ts'
import { extensionFixture, extensionReceipt, inspectingDispatch } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { receiptHash, verifyStepReceipt } from '../src/workflow-receipts.ts'

const sha256 = text => createHash('sha256').update(text).digest('hex')
const keyFields = ['product', 'year', 'region']
const columns = { product: 'string', year: 'year', region: 'string', path: 'path' }
const row = (region, path) => ({ product: 'land', year: 2025, region, path })
const spatial = { declaredCrs: 'EPSG:32654', declaredUnit: 'meter' }
const wire = (fromNodeId, toNodeId, toPort = 'input') =>
  ({ edgeId: fromNodeId + '-' + toNodeId + '-' + toPort, fromNodeId, fromPort: 'output', toNodeId, toPort })
const source = (nodeId, sources, outputs) =>
  ({ kind: 'input', nodeId, ...spatial, params: { dataType: 'vector[]', batch: { keyFields, sources, ...(outputs && { outputs }) } } })
const fan = nodeId => ({ kind: 'fan_out', nodeId, params: { dataType: 'vector' } })
const repair = nodeId => ({ kind: 'tool', nodeId, toolName: 'vector.geometry.repair', params: { output: nodeId + '.gpkg' } })
const merge = { kind: 'tool', nodeId: 'merge', toolName: 'vector.overlay.intersection', params: { output: 'merged.gpkg' } }
const sink = { kind: 'output', nodeId: 'sink', params: { dataType: 'vector' } }
const base = {
  schemaVersion: 'gis-workflow.v2', workflowId: 'table', name: 'Table', revision: 1, assetSnapshotDigest: 'none',
  budget: { maxWallClockSec: 30, maxCpuThreads: 2, maxRamMiB: 128, allowGpu: false, maxNodes: 10, maxFanOutItems: 3 },
}
function workflow(rows = [row('west', 'west-zone.gpkg'), row('east', 'east-zone.gpkg')]) {
  return {
    ...base,
    nodes: [
      source('left-source', {
        scenes: { columns, inputs: { input: 'path' }, csv: 'product,year,region,path\nland,2025,east,east.gpkg\nland,2025,west,west.gpkg' },
        resources: {
          columns: { ...columns, path: 'resource' }, inputs: { catalog: 'path' },
          rows: [row('west', 'catalog:west'), row('east', 'catalog:east')],
        },
      }, { 'left-output': 'out/{product}-{year}-{region}.gpkg' }),
      source('right-source', { zones: { columns, inputs: { overlay: 'path' }, rows } }),
      fan('left-fan'), fan('right-fan'), repair('left'), repair('right'), merge, sink,
    ],
    edges: [wire('left-source', 'left-fan'), wire('right-source', 'right-fan'), wire('left-fan', 'left'),
      wire('right-fan', 'right'), wire('left', 'merge'), wire('right', 'merge', 'overlay'), wire('merge', 'sink')],
  }
}
function setup(t, execute, agent = {}, extensions, batchPolicy) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-table-'))
  agent.session ??= {}
  agent.session.header = { cwd: root }
  for (const name of ['east.gpkg', 'west.gpkg', 'east-zone.gpkg', 'west-zone.gpkg', 'one.gpkg', 'two.gpkg',
    'east.nc', 'west.nc', 'east-base.nc', 'west-base.nc']) writeFileSync(join(root, name), name)
  const runner = new GisWorkflowRunner(join(root, 'workflow.sqlite'), agent, execute, extensions, batchPolicy)
  t.after(() => { runner.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, runner }
}
async function ready(runner, spec) {
  const plan = await runner.prepareWorkflow(spec, { workspaceRoot: runner.agent.session.header.cwd })
  const id = runner.createRun(plan.workflow)
  const { run, fence } = runner.getRunSnapshot(id)
  runner.approveRun(id, { ...run, ...fence, approvedBy: 'operator' })
  return { id, compiled: plan, fence: runner.acquireLease(id, 'host', fence) }
}
function result(request, output, artifacts = []) {
  return { nodeFingerprint: request.compiled.nodePlans.find(p => p.node.nodeId === request.nodeId).nodeFingerprint,
    callId: request.nodeId, verified: true, verifiedFacts: [], artifacts, value: { output } }
}

test('CSV and manifest samples join by key through publication, fan-in and exported receipts', async t => {
  const calls = []
  const refs = new Map()
  const { root, runner } = setup(t, (_, request) => {
    const { nodeId, batch, bindings, runId } = request
    const { itemKey, outputTargets } = batch
    const { region } = JSON.parse(itemKey)
    calls.push([nodeId, region])
    const ref = (path, kind) => ({ path, sha256: sha256(path), itemKey, kind,
      mediaType: 'application/geopackage+sqlite3', receiptDigest: sha256(nodeId + itemKey) })
    if (nodeId === 'left') {
      assert.deepEqual(bindings, { input: region + '.gpkg' })
      const path = 'out/land-2025-' + region + '.gpkg'
      assert.deepEqual(outputTargets, { output: path })
      const artifact = ref(path, 'artifact_ref')
      const stagedPath = join(root, 'staged')
      const targetPath = join(root, path)
      mkdirSync(dirname(targetPath), { recursive: true })
      writeFileSync(stagedPath, path)
      const confirm = request.beforeCommit([{ artifactPath: path, stagedPath, targetPath, sha256: artifact.sha256 }])
      renameSync(stagedPath, targetPath)
      confirm()
      refs.set(nodeId + itemKey, artifact)
      return result(request, artifact, [artifact])
    }
    if (nodeId === 'right') {
      assert.deepEqual(bindings, { input: region + '-zone.gpkg' })
      const receipt = ref('receipts/' + region + '.json', 'receipt_ref')
      refs.set(nodeId + itemKey, receipt)
      return result(request, receipt)
    }
    if (region === 'east') {
      runner.db.prepare("UPDATE workflow_samples SET sample_index=1-sample_index WHERE run_id=? AND node_id='right'").run(runId)
    }
    assert.deepEqual(bindings, { input: refs.get('left' + itemKey), overlay: refs.get('right' + itemKey) })
    const merged = ref('merged-' + region + '.gpkg', 'artifact_ref')
    refs.set(nodeId + itemKey, merged)
    return result(request, merged)
  })
  const spec = workflow()
  const { id, fence, compiled } = await ready(runner, spec)
  const left = compiled.nodePlans.find(p => p.node.nodeId === 'left-source').batch
  const right = compiled.nodePlans.find(p => p.node.nodeId === 'right-source').batch
  const snapshot = await runner.startRun(id, fence)
  assert.equal(snapshot.run.state, 'completed')
  const steps = runner.exportRunReceipts(id).receipts
  assert.ok(steps.every(verifyStepReceipt))
  for (const { itemKey, inputDigest, inputs, fields, outputs } of left.samples) {
    const { region } = JSON.parse(itemKey)
    const leftSample = snapshot.samples.find(s => s.nodeId === 'left' && s.itemKey === itemKey)
    const mergeSample = snapshot.samples.find(s => s.nodeId === 'merge' && s.itemKey === itemKey)
    assert.equal(leftSample.inputDigest, inputDigest)
    assert.deepEqual(leftSample.params.batch.sources['left-source'], { itemKey, inputDigest, inputs, fields, outputs, slots: left.slots })
    const leftStep = runner.getStepReceipt(id, 'left', itemKey)
    const rightStep = runner.getStepReceipt(id, 'right', itemKey)
    const merged = runner.getStepReceipt(id, 'merge', itemKey)
    assert.equal(leftStep.metadata.batchInputDigest, inputDigest)
    assert.notEqual(leftStep.inputDigest, inputDigest)
    assert.deepEqual(leftStep.metadata.outputTargets, { output: outputs['left-output'] })
    assert.deepEqual(leftStep.outputArtifacts.map(a => [a.path, a.publicationState]), [[outputs['left-output'], 'published']])
    assert.equal(mergeSample.inputDigest, receiptHash({
      'left-source': inputDigest, 'right-source': right.samples.find(s => s.itemKey === itemKey).inputDigest,
    }))
    assert.deepEqual(merged.upstreamReceiptDigests, [leftStep.receiptDigest, rightStep.receiptDigest])
    assert.deepEqual(merged.metadata.inputBindings, { input: refs.get('left' + itemKey), overlay: refs.get('right' + itemKey) })
    assert.deepEqual(runner.getStepReceipt(id, 'sink', itemKey).metadata.inputBindings, { input: refs.get('merge' + itemKey) })
    assert.equal(calls.filter(([node, field]) => node === 'merge' && field === region).length, 1)
  }
})

test('duplicate and unmatched composite keys are refused before tools run', async t => {
  const { runner } = setup(t, () => assert.fail('Unexpected tool dispatch'))
  assert.throws(() => runner.createRun(workflow([row('east', 'one.gpkg'), row('east', 'two.gpkg')])),
    { code: 'DUPLICATE_BATCH_KEY' })
  const { id, fence } = await ready(runner, workflow([row('east', 'one.gpkg'), row('south', 'two.gpkg')]))
  await assert.rejects(runner.startRun(id, fence), { code: 'UNMATCHED_BATCH_KEY' })
  const snapshot = runner.getRunSnapshot(id)
  assert.equal(snapshot.run.state, 'failed')
  assert.ok(snapshot.nodes.every(node => node.attempt === 0))
  assert.deepEqual(snapshot.samples, [])
})

test('planning unwraps only a legacy path parameter and leaves object arguments intact', async () => {
  const input = { path: 'source.gpkg', sha256: sha256('source'), itemKey: 'sample', kind: 'artifact_ref' }
  const overlay = { path: 'ledger.json', receiptDigest: sha256('ledger'), itemKey: 'sample', kind: 'receipt_ref' }
  const spec = { ...base, nodes: [
    { kind: 'input', nodeId: 'input', ...spatial, params: { dataType: 'vector', value: input } },
    { kind: 'input', nodeId: 'overlay', ...spatial, params: { dataType: 'vector', value: overlay } },
    merge,
  ], edges: [wire('input', 'merge'), wire('overlay', 'merge', 'overlay')] }
  let calls = 0
  const { ctx, agent } = inspectingDispatch(call => {
    calls++
    assert.deepEqual(JSON.parse(call.arguments), { input: input.path, overlay, output: 'merged.gpkg' })
    return {}
  })
  ctx.tools.executable = () => ({ parameters: { type: 'object', properties: {
    input: { type: 'string' }, overlay: { type: 'object' }, output: { type: 'string' },
  } } })
  agent.session.header = {}
  await runWorkflowNode(ctx, agent, { compiled: compileGisWorkflowV2(spec), runId: 'test', nodeId: 'merge',
    bindings: { input, overlay } }, new AbortController().signal)
  assert.equal(calls, 1)
})

function extensionBatch() {
  const dataset = { kind: 'input', nodeId: 'datasets', params: { dataType: 'workspace-file[]', batch: {
    keyFields,
    sources: { files: { columns, inputs: { input_path: 'path' }, rows: [row('west', 'west.nc'), row('east', 'east.nc')] } },
    outputs: { 'decode-output_path': 'decoded/{region}.tif', 'operator-output_dir': 'operators/{region}' },
  } } }
  const decode = { kind: 'tool', nodeId: 'decode', toolName: 'gis_format_decode', params: {
    codec_extension_id: 'decoder', format: 'netcdf', variable: 'temperature', time_slice: 0, level: 'none',
    target_grid: 'native', crs: 'EPSG:4326', params: { scale: 1 },
  } }
  const operator = { kind: 'tool', nodeId: 'operator', toolName: 'gis_extension_run_operator',
    params: { capability_tag: 'measure', params: { scale: 1 } } }
  return { ...base, nodes: [
    dataset, { ...fan('each'), params: { dataType: 'workspace-file' } }, decode, operator,
    { kind: 'output', nodeId: 'results', params: { dataType: 'json' } },
    { kind: 'output', nodeId: 'ledger', params: { dataType: 'receipt-ref[]' } },
  ], edges: [
    wire('datasets', 'each'), wire('each', 'decode', 'input_path'),
    { ...wire('decode', 'operator'), fromPort: 'artifact_ref' },
    { ...wire('operator', 'results'), fromPort: 'value' },
    { ...wire('operator', 'ledger'), fromPort: 'receipt_ref' },
  ] }
}

test('CSV fan-out runs built-in GeoParquet decode without extension pins and records its readback', async t => {
  const spec = extensionBatch()
  spec.nodes = spec.nodes.filter(node => ['datasets', 'each', 'decode', 'ledger'].includes(node.nodeId))
  spec.nodes[0].params.batch.sources.files = { columns, inputs: { input_path: 'path' },
    csv: 'product,year,region,path\nland,2025,east,east.parquet\nland,2025,west,west.geoparquet' }
  spec.nodes[0].params.batch.outputs = { 'decode-output_path': 'decoded/{region}.geoparquet' }
  spec.nodes[2].params = { format: 'geoparquet' }
  spec.edges = [wire('datasets', 'each'), wire('each', 'decode', 'input_path'),
    { ...wire('decode', 'ledger'), fromPort: 'receipt_ref' }]
  const paths = ['east.parquet', 'west.geoparquet']
  const calls = []
  const { ctx, agent } = inspectingDispatch((call, invocation) => {
    const { input_path, output_path, ...args } = JSON.parse(call.arguments)
    assert.deepEqual(args, { format: 'geoparquet' })
    assert.equal(invocation.extensionBinding, undefined)
    assert.equal(invocation.expectedInputs[input_path].sha256, sha256(input_path))
    calls.push(input_path)
    return { format: 'geoparquet', value: { artifact_kind: 'geoparquet', feature_count: 2 }, image: 'sci',
      files: [{ path: output_path, size_bytes: 1, sha256: sha256(output_path) }],
      sandbox: { backend: 'L1_OCI', image: 'gis-oci-sci:v9', exitCode: 0, network: 'none', durationMs: 1, readback_verified: true } }
  })
  const { root, runner } = setup(t, (owner, request, signal) => runWorkflowNode(ctx, owner, request, signal), agent)
  for (const input of paths) writeFileSync(join(root, input), input)
  const { id, fence } = await ready(runner, spec)
  const snapshot = await runner.startRun(id, fence)
  assert.equal(snapshot.run.state, 'completed', JSON.stringify(snapshot.run.error))
  assert.deepEqual(calls, paths)
  assert.equal(runner.getStepReceipt(id, 'ledger').metadata.inputBindings.input.length, paths.length)

  const custom = structuredClone(spec)
  custom.nodes[2].params.capability_tag = 'custom-geoparquet'
  assert.throws(() => compileGisWorkflowV2(custom), /EXTENSION/u)
  const archive = structuredClone(spec)
  archive.nodes[0].params.batch.sources.files.csv = 'product,year,region,path\nland,2025,east,east.zarr.zip'
  writeFileSync(join(root, 'east.zarr.zip'), 'archive')
  const blocked = await ready(runner, archive)
  await assert.rejects(runner.startRun(blocked.id, blocked.fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
  assert.deepEqual(calls, paths)
})

test('a JSON fan-out binds a CSV and manifest file map directly to a frozen operator', async t => {
  const extensionRoot = mkdtempSync(join(tmpdir(), 'workflow-file-map-'))
  t.after(() => rmSync(extensionRoot, { recursive: true, force: true }))
  const { install, activate, extensions } = extensionFixture(extensionRoot)
  const pinned = install()
  activate(pinned)
  const spec = extensionBatch()
  spec.nodes = spec.nodes.filter(node => ['datasets', 'each', 'operator', 'ledger'].includes(node.nodeId))
  const dataset = spec.nodes.find(node => node.nodeId === 'datasets')
  dataset.params.dataType = 'json[]'
  delete dataset.params.batch.outputs
  dataset.params.batch.sources = {
    primary: { columns, inputs: { primary: 'path' }, csv: 'product,year,region,path\nland,2025,east,east.nc\nland,2025,west,west.nc' },
    baseline: { columns, inputs: { baseline: 'path' }, rows: [row('west', 'west-base.nc'), row('east', 'east-base.nc')] },
  }
  spec.nodes.find(node => node.nodeId === 'each').params.dataType = 'json'
  spec.edges = [wire('datasets', 'each'), wire('each', 'operator', 'inputs'),
    { ...wire('operator', 'ledger'), fromPort: 'receipt_ref' }]
  const invalid = structuredClone(spec)
  invalid.nodes[0].params.batch.sources.baseline.columns.path = 'resource'
  assert.throws(() => compileGisWorkflowV2(invalid, { extensions }), { code: 'TYPE_MISMATCH' })
  const keys = []
  const { ctx, agent } = inspectingDispatch((call, { itemKey, extensionBinding }) => {
    const { region } = JSON.parse(itemKey)
    assert.deepEqual(extensionBinding, pinned.binding)
    assert.equal(JSON.parse(call.arguments).snapshot_id, pinned.binding.snapshot_id)
    assert.deepEqual(JSON.parse(call.arguments).inputs, { primary: region + '.nc', baseline: region + '-base.nc' })
    keys.push(itemKey)
    return extensionReceipt(pinned.binding)
  })
  const { runner } = setup(t, (owner, request, signal) => runWorkflowNode(ctx, owner, request, signal, extensions), agent, extensions)
  const { id, fence } = await ready(runner, spec)
  assert.equal((await runner.startRun(id, fence)).run.state, 'completed')
  const receipt = runner.getStepReceipt(id, 'ledger')
  assert.equal(keys.length, 2)
  assert.deepEqual(receipt.metadata.inputBindings.input.map(ref => ref.itemKey), keys)
  const bundle = runner.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)

  const { receiptDigest: _original, ...payload } = receipt
  const incomplete = { ...payload, upstreamReceiptDigests: payload.upstreamReceiptDigests.slice(1) }
  const altered = { ...bundle, receipts: [...bundle.receipts.slice(0, -1), { ...incomplete, receiptDigest: receiptHash(incomplete) }] }
  assert.throws(() => verifyDagReceiptBundle(altered, verifyStepReceipt), { code: 'DAG_PARENT_CHAIN_INVALID' })
})

for (const behavior of ['stable pins', 'active switch', 'payload drift', 'reply mismatch']) test('keyed extension calls handle ' + behavior, async t => {
  const extensionRoot = mkdtempSync(join(tmpdir(), 'workflow-pins-'))
  t.after(() => rmSync(extensionRoot, { recursive: true, force: true }))
  const { install, activate, extensions } = extensionFixture(extensionRoot)
  const operator = install()
  const codec = install({ kind: 'codec', extension_id: 'decoder' })
  const next = [install({ version: '2' }), install({ kind: 'codec', extension_id: 'decoder', version: '2' })]
  const calls = []
  const { ctx, agent } = inspectingDispatch((call, invocation) => {
    const args = JSON.parse(call.arguments)
    const { nodeId, itemKey } = invocation
    const { region } = JSON.parse(itemKey)
    const selected = nodeId === 'decode' ? codec : operator
    calls.push([nodeId, region])
    assert.deepEqual(invocation.extensionBinding, selected.binding)
    assert.equal(args.snapshot_id, selected.binding.snapshot_id)
    assert.equal(args.expected_manifest_sha256, selected.binding.manifest_sha256)
    if (nodeId === 'decode') {
      assert.equal(args.input_path, region + '.nc')
      assert.equal(invocation.expectedInputs[args.input_path].sha256, sha256(args.input_path))
      assert.equal(args.output_path, 'decoded/' + region + '.tif')
      if (behavior === 'active switch' && calls.length === 1) activate(...next)
      return { ...extensionReceipt(selected.binding), format: 'netcdf',
        files: [{ path: args.output_path, sha256: sha256(args.output_path), size_bytes: 1 }] }
    }
    assert.deepEqual(args.inputs, { source: 'decoded/' + region + '.tif' })
    assert.equal(args.output_dir, 'operators/' + region)
    if (behavior === 'payload drift') writeFileSync(join(selected.path, 'payload', 'run.py'), '# changed in flight\n')
    if (behavior === 'reply mismatch') return extensionReceipt(next[0].binding)
    return { ...extensionReceipt(selected.binding), value: {
      artifact_ref: { kind: 'artifact_ref', path: args.inputs.source, sha256: sha256(args.inputs.source), itemKey, mediaType: 'image/tiff' },
      receipt_ref: { kind: 'receipt_ref', receiptDigest: sha256(itemKey), itemKey },
    } }
  })
  const { runner } = setup(t, (owner, request, signal) => {
    if (request.nodeId === 'decode') {
      assert.deepEqual(request.extensionSnapshot, codec.binding)
    } else {
      assert.deepEqual(request.extensionSnapshot, operator.binding)
      assert.equal(request.bindings.input.kind, 'artifact_ref')
      assert.equal(request.bindings.input.itemKey, request.batch.itemKey)
    }
    return runWorkflowNode(ctx, owner, request, signal, extensions)
  }, agent, extensions, { skipBusinessErrors: ['BUSINESS_NO_VALID_PIXELS'] })
  activate(operator, codec)
  const { id, fence } = await ready(runner, extensionBatch())
  if (behavior !== 'stable pins') {
    await assert.rejects(runner.startRun(id, fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
    assert.deepEqual(calls, behavior === 'active switch' ? [['decode', 'east']] : [['decode', 'east'], ['operator', 'east']])
    assert.equal(runner.getRunSnapshot(id).run.error.code, 'APPROVAL_DIGEST_MISMATCH')
    assert.deepEqual(runner.listStepReceipts(id, 'operator'), [])
    assert.deepEqual(runner.listStepReceipts(id, 'ledger'), [])
    return
  }

  const finished = await runner.startRun(id, fence)
  assert.equal(finished.run.state, 'completed')
  assert.deepEqual(calls, [['decode', 'east'], ['operator', 'east'], ['decode', 'west'], ['operator', 'west']])
  const bundle = runner.exportRunReceipts(id)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
  const aggregated = runner.getStepReceipt(id, 'ledger')
  assert.equal(aggregated.metadata.collectedFrom, 'operator')
  const operators = runner.listStepReceipts(id, 'operator')
  assert.deepEqual(aggregated.upstreamReceiptDigests, operators.map(step => step.receiptDigest))
  for (const [index, step] of operators.entries()) {
    const { itemKey, metadata } = step
    const decoded = runner.getStepReceipt(id, 'decode', itemKey)
    assert.deepEqual(decoded.metadata.extensionSnapshot, codec.binding)
    assert.deepEqual(metadata.extensionSnapshot, operator.binding)
    assert.deepEqual(step.upstreamReceiptDigests, [decoded.receiptDigest])
    assert.deepEqual(metadata.inputBindings.input, finished.samples.find(s => s.nodeId === 'decode' && s.itemKey === itemKey)
      .outputs.artifact_ref)
    const result = runner.getStepReceipt(id, 'results', itemKey).metadata.inputBindings.input
    assert.equal(result.artifact_ref.mediaType, 'image/tiff')
    assert.deepEqual(result.receipt_ref, { kind: 'receipt_ref', receiptDigest: sha256(itemKey), itemKey })
    assert.deepEqual(aggregated.metadata.inputBindings.input[index],
      finished.samples.find(s => s.nodeId === 'operator' && s.itemKey === itemKey).outputs.receipt_ref)
  }
})
