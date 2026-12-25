/** Workflow JSON, reviewed contracts and revision reuse through the package's source entry. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import GisPluginCatalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import {
  compileGisWorkflowV2, computeApprovalDigests, computeBudgetDigest, computeDirtyNodes, computeGraphDigest,
  computeParamsDigest, gisWorkflowV2Schema, lookupWorkflowToolContract, WorkflowValidationError,
} from '../src/index.ts'
import { describeWorkflowParameters, runWorkflowNode } from '../src/workflow-execution.ts'
import { extensionFixture, extensionWorkflow, inspectingDispatch } from './fixtures/workflow-extensions.mjs'
import { workflowExtensionTool, workflowToolContractSchema } from '../src/workflow-contracts.ts'
import generated from '../src/workflow-contracts.generated.ts'
import cartography from '../src/workflow-cartography.json' with { type: 'json' }
import { gisCapability, gisResourceBudget } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { apply as registerWorkflowTools } from '../src/workflow-dag.ts'

const fixture = new URL('./fixtures/gis-workflow.v2.json', import.meta.url)
const workflow = () => JSON.parse(readFileSync(fixture, 'utf8'))
const node = (graph, id) => graph.nodes.find(node => node.nodeId === id)
const edge = (graph, id) => graph.edges.find(edge => edge.edgeId === id)
const plan = (compiled, id) => compiled.nodePlans.find(plan => plan.node.nodeId === id)

test('workflow tools show the version, graph fields, a compilable CSV batch and scientific data ports', () => {
  const definitions = new Map()
  registerWorkflowTools({
    gisWorkflowDagTools: {}, effect: register => register(),
    tools: { register: definition => definitions.set(definition.name, projectToolSchema(definition, true)) },
  })
  const draft = gisWorkflowV2Schema.parse(workflow())
  const create = definitions.get('gis.workflow.create').parameters.properties.workflow.description
  const examples = [...create.matchAll(/`([^`]+)`/gu)]
  assert.equal(examples.length, 1)
  const compiled = compileGisWorkflowV2({ ...draft, ...JSON.parse(examples[0][1]) })
  assert.deepEqual(plan(compiled, 'files').batch.samples.map(sample => sample.inputs), [{ input_path: 'data.parquet' }])
  assert.equal(plan(compiled, 'files').outputs.output.dataType, 'workspace-file[]')
  assert.equal(plan(compiled, 'each').node.params.dataType, 'workspace-file')
  for (const action of ['create', 'validate', 'propose_revision']) {
    const { description } = definitions.get('gis.workflow.' + action).parameters.properties.workflow
    assert(description.includes(`schemaVersion to "${draft.schemaVersion}"`))
    for (const field of [...Object.keys(draft), ...Object.keys(draft.budget), ...Object.keys(draft.edges[0])]) {
      assert.match(description, new RegExp(`\\b${field}\\b`, 'u'))
    }
    if (action !== 'create') {
      assert.doesNotMatch(description, /`|data\.parquet/u)
      assert.match(description, /gis\.workflow\.create/u)
    }
    assert.match(description, /csv or rows per source/u)
    for (const [name, args] of [['gis_format_decode', { format: 'geoparquet' }], ['map.statistics.chart', {}]]) {
      const { inputs, outputs } = lookupWorkflowToolContract(name, args)
      assert(description.includes(name))
      for (const port of [...inputs, ...outputs].filter(({ name }) => ['input_path', 'value', 'artifact_ref', 'chart', 'outputs'].includes(name))) {
        assert.match(description, new RegExp(`\\b${port.name}\\b`, 'u'))
      }
    }
  }
  assert.deepEqual(definitions.get('gis.workflow.approve').parameters.required, [
    'runId', 'expectedRevision', 'expectedLeaseGeneration', 'graphDigest', 'paramsDigest', 'assetSnapshotDigest', 'budgetDigest',
  ])
})

test('projects only executable and admitted declarations with their constraints, wire bindings and frozen pins', async () => {
  const graph = workflow()
  const { approvalDigests } = compileGisWorkflowV2(graph)
  const source = { type: 'object', properties: { column: { type: 'string' } }, required: ['column'], additionalProperties: false }
  const schema = { type: 'object', required: ['input', 'distance_m'], properties: {
    input: { type: 'string' },
    distance_m: { type: 'number', description: 'Buffer distance in meters', default: 0 },
    cap: { type: 'string', enum: ['flat', 'round'] },
    dissolved: { type: 'boolean', default: false },
    fixed: { type: 'null', const: null },
    source,
  } }
  const extension = {
    nodeId: 'extension', kind: 'tool', toolName: 'gis_extension_run_operator', params: {},
    extensionBinding: { kind: 'operator' },
  }
  const withExtension = { ...graph, nodes: [...graph.nodes, extension], edges: [
    ...graph.edges, { ...edge(graph, 'buffer'), toNodeId: 'extension' },
  ] }
  const extensionSchema = { type: 'object', properties: {
    inputs: { type: 'object' }, extension_id: { type: 'string' }, snapshot_id: { type: 'string' },
    expected_manifest_sha256: { type: 'string' },
  } }
  let disposed = 0
  const agent = { id: 'session', model: { current: () => ({ model: 'test' }) } }
  const ctx = {
    get: () => ({ async workflowAdmission(_agent, _plugin, toolName) { return () => toolName !== 'vector.reproject' } }),
    agents: { get: () => agent, withInitiator: (_agent, fn) => fn() },
    tools: {
      async resolve() { return { dispose() { disposed++ } } },
      executable(name) { return { parameters: name === extension.toolName ? extensionSchema : schema } },
    },
  }
  const fields = await describeWorkflowParameters(ctx, agent, withExtension, new AbortController().signal)
  assert.deepEqual([...fields.keys()], ['metric-buffer', 'extension'])
  const editable = { required: false, wired: false, frozen: false }
  assert.deepEqual(fields.get('metric-buffer'), [
    { ...editable, name: 'input', type: 'string', required: true, wired: true },
    { ...editable, name: 'distance_m', type: 'number', required: true, description: 'Buffer distance in meters', default: 0 },
    { ...editable, name: 'cap', type: 'string', enum: ['flat', 'round'] },
    { ...editable, name: 'dissolved', type: 'boolean', default: false },
    { ...editable, name: 'fixed', type: 'null', const: null, frozen: true },
    { ...editable, name: 'source', type: 'object', constraints: {
      properties: source.properties, required: source.required, additionalProperties: false,
    } },
  ])
  assert.notEqual(fields.get('metric-buffer')[2].enum, schema.properties.cap.enum)
  assert.deepEqual(fields.get('extension').map(({ name, wired, frozen }) => [name, wired, frozen]), [
    ['inputs', true, false], ['extension_id', false, true], ['snapshot_id', false, true], ['expected_manifest_sha256', false, true],
  ])
  assert.equal(disposed, 1)
  assert.deepEqual(computeApprovalDigests(graph), approvalDigests)
})

const refuses = (graph, code, details, options) => {
  assert.throws(() => compileGisWorkflowV2(graph, options), (error) => {
    assert.ok(error instanceof WorkflowValidationError)
    assert.equal(error.code, code)
    for (const [key, expected] of Object.entries(details ?? {})) assert.equal(error.diagnostic[key], expected)
    return true
  })
}

test('standalone spatial inputs require a known CRS and unit even without a consumer', () => {
  const input = { kind: 'input', nodeId: 'alone', params: { dataType: 'raster' } }
  const draft = { ...workflow(), nodes: [input], edges: [] }
  refuses(draft, 'UNDECLARED_CRS')
  input.declaredCrs = 'EPSG:4326'
  refuses(draft, 'UNDECLARED_UNIT')
  input.declaredUnit = 'unknown'
  refuses(draft, 'UNDECLARED_UNIT')
  input.declaredUnit = 'degree'
  compileGisWorkflowV2(draft)
  const buffer = { kind: 'tool', nodeId: 'buffer', toolName: 'vector.buffer', params: { input: 'file.gpkg' } }
  draft.nodes = [buffer]
  refuses(draft, 'UNDECLARED_CRS')
  buffer.declaredCrs = 'EPSG:26918'
  refuses(draft, 'UNDECLARED_UNIT')
  buffer.declaredUnit = 'meter'
  compileGisWorkflowV2(draft)
})

test('workflow activation binds the approved pack digest independently of the active snapshot', () => {
  const params = { packId: 'symbols' }
  const activate = { kind: 'tool', nodeId: 'activate', toolName: 'gis.asset.activate', params }
  const draft = { ...workflow(), assetSnapshotDigest: 'a'.repeat(64), nodes: [activate], edges: [] }
  const expected = { nodeId: 'activate', path: 'params.selector' }
  refuses(draft, 'PACK_DIGEST_REQUIRED', expected)
  for (const selector of ['1.0', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 1, null]) {
    params.selector = selector
    refuses(draft, 'PACK_DIGEST_REQUIRED', expected)
  }
  params.selector = 'b'.repeat(64)
  const compiled = compileGisWorkflowV2(draft)
  assert.equal(plan(compiled, 'activate').node.params.selector, params.selector)
  refuses({ ...draft, assetSnapshotDigest: 'none' }, 'INVALID_WORKFLOW')
  params.selector = 'c'.repeat(64)
  assert.notEqual(compileGisWorkflowV2(draft).approvalDigests.paramsDigest, compiled.approvalDigests.paramsDigest)
})

test('workflow rollback requires one exact generation or digest and an active snapshot pin', () => {
  const digest = 'a'.repeat(64)
  const rollback = { kind: 'tool', nodeId: 'rollback', toolName: 'gis.asset.rollback' }
  const draft = { ...workflow(), assetSnapshotDigest: digest, nodes: [rollback], edges: [] }
  for (const params of [{}, { targetGeneration: -1 }, { targetDigest: 'previous' },
    { targetGeneration: 0, targetDigest: digest }]) {
    rollback.params = params
    refuses(draft, 'INVALID_WORKFLOW')
  }
  for (const params of [{ targetGeneration: 0 }, { targetDigest: digest }]) {
    rollback.params = params
    compileGisWorkflowV2(draft)
    refuses({ ...draft, assetSnapshotDigest: 'none' }, 'INVALID_WORKFLOW')
  }
})

test('compiles workflow JSON and resolves the explicit projected metre output', () => {
  const draft = gisWorkflowV2Schema.parse(workflow())
  const compiled = compileGisWorkflowV2(draft)
  assert.deepEqual(compiled.order, ['parcels', 'reproject', 'metric-buffer', 'result'])
  assert.deepEqual(plan(compiled, 'reproject').outputs.output, {
    dataType: 'vector', crs: { id: 'EPSG:26918', kind: 'projected', unit: 'meter' }, unit: 'meter',
  })
  assert.equal(plan(compiled, 'metric-buffer').outputs.output.crs.id, 'EPSG:26918')
  assert.equal(plan(compiled, 'reproject').workflowContract.toolName, 'vector.reproject')
  assert.ok(Object.isFrozen(plan(compiled, 'reproject').node.params))
  assert.equal(Object.isFrozen(draft.nodes[0].params), false)
  node(draft, 'reproject').params.targetCrs = 'EPSG:32618'
  const utm18 = compileGisWorkflowV2(draft)
  assert.equal(plan(utm18, 'metric-buffer').outputs.output.crs.id, 'EPSG:32618')
})

test('canonical digests and fingerprints survive reordered JSON and canvas edits', () => {
  const original = workflow()
  const reordered = workflow()
  reordered.nodes.reverse()
  reordered.edges.reverse()
  const parcels = node(reordered, 'parcels')
  parcels.params = { selection: { layer: 'parcels', ids: [1, 2] }, path: 'parcels.gpkg', dataType: 'vector' }
  parcels.ui = { x: -100, y: 42 }
  const compiled = compileGisWorkflowV2(original)
  assert.deepEqual(computeApprovalDigests(reordered), compiled.approvalDigests)
  assert.deepEqual(compileGisWorkflowV2(reordered).nodePlans.map(node => node.nodeFingerprint),
    compiled.nodePlans.map(node => node.nodeFingerprint))
  const { graphDigest, paramsDigest, assetSnapshotDigest, budgetDigest } = compiled.approvalDigests
  assert.equal(computeGraphDigest(original), graphDigest)
  assert.equal(computeParamsDigest(original), paramsDigest)
  assert.equal(computeBudgetDigest(original), budgetDigest)
  assert.equal(assetSnapshotDigest, 'none')
  for (const hash of [graphDigest, paramsDigest, budgetDigest, ...compiled.nodePlans.map(node => node.nodeFingerprint)]) {
    assert.match(hash, /^[a-f0-9]{64}$/u)
  }
  parcels.params.selection.ids.reverse()
  assert.notEqual(computeParamsDigest(reordered), paramsDigest)
  assert.equal(computeGraphDigest(reordered), graphDigest)
  reordered.budget.maxRamMiB *= 2
  assert.notEqual(computeBudgetDigest(reordered), budgetDigest)
})

test('rejects missing and unknown spatial declarations and mismatched edge semantics', () => {
  for (const [property, unknown, code] of [
    ['declaredCrs', 'EPSG:999999', 'UNDECLARED_CRS'],
    ['declaredUnit', 'unknown', 'UNDECLARED_UNIT'],
  ]) {
    const draft = workflow()
    delete node(draft, 'parcels')[property]
    refuses(draft, code, { nodeId: 'parcels', port: 'output' })
    node(draft, 'parcels')[property] = unknown
    refuses(draft, code, { nodeId: 'parcels', port: 'output' })
  }
  const direct = workflow()
  direct.nodes = direct.nodes.filter(node => node.nodeId !== 'reproject')
  direct.edges = direct.edges.filter(edge => edge.edgeId !== 'prepare')
  edge(direct, 'buffer').fromNodeId = 'parcels'
  refuses(direct, 'CRS_MISMATCH', { nodeId: 'metric-buffer', edgeId: 'buffer', port: 'input' })
  Object.assign(node(direct, 'parcels'), { declaredCrs: 'EPSG:32654', declaredUnit: 'pixel' })
  refuses(direct, 'UNIT_MISMATCH', { nodeId: 'metric-buffer', edgeId: 'buffer' })
  Object.assign(node(direct, 'parcels'), { params: { dataType: 'raster' }, declaredUnit: 'meter' })
  refuses(direct, 'TYPE_MISMATCH', { nodeId: 'metric-buffer', edgeId: 'buffer' })

  const wrongTarget = workflow()
  node(wrongTarget, 'reproject').params.targetCrs = 'EPSG:4326'
  refuses(wrongTarget, 'CRS_MISMATCH', { nodeId: 'reproject', port: 'output' })
  const wrongZone = workflow()
  node(wrongZone, 'metric-buffer').declaredCrs = 'EPSG:32654'
  refuses(wrongZone, 'CRS_MISMATCH', { nodeId: 'metric-buffer', port: 'output' })
})

test('rejects cycles, absent ports and over-budget node counts', () => {
  const cyclic = workflow()
  edge(cyclic, 'prepare').fromNodeId = 'metric-buffer'
  refuses(cyclic, 'CYCLE_DETECTED')
  const missing = workflow()
  edge(missing, 'prepare').toPort = 'unregistered'
  refuses(missing, 'UNKNOWN_PORT', { nodeId: 'reproject', edgeId: 'prepare' })
  const overBudget = workflow()
  overBudget.budget.maxNodes = 3
  refuses(overBudget, 'BUDGET_EXCEEDED', { path: 'budget.maxNodes' })
})

test('same-as-input policies compare concrete CRS identifiers across input bindings', () => {
  const draft = workflow()
  const first = node(draft, 'parcels')
  const second = { ...first, nodeId: 'zones', declaredCrs: 'EPSG:32654', declaredUnit: 'meter' }
  const overlay = { nodeId: 'overlay', kind: 'tool', toolName: 'vector.overlay.intersection', params: {} }
  draft.nodes = [overlay, first, second, node(draft, 'result')]
  draft.edges = [
    { edgeId: 'first', fromNodeId: 'parcels', fromPort: 'output', toNodeId: 'overlay', toPort: 'input' },
    { edgeId: 'second', fromNodeId: 'zones', fromPort: 'output', toNodeId: 'overlay', toPort: 'overlay' },
    { edgeId: 'result', fromNodeId: 'overlay', fromPort: 'output', toNodeId: 'result', toPort: 'input' },
  ]
  refuses(draft, 'CRS_MISMATCH', { nodeId: 'overlay', edgeId: 'second', port: 'overlay' })
  first.declaredCrs = second.declaredCrs
  first.declaredUnit = second.declaredUnit
  assert.equal(plan(compileGisWorkflowV2(draft), 'overlay').outputs.output.crs.id, 'EPSG:32654')
})

test('requires complete explicit tool semantics', () => {
  const draft = workflow()
  const buffer = node(draft, 'metric-buffer')
  buffer.toolName = 'fixture.buffer'
  refuses(draft, 'UNDECLARED_WORKFLOW_CONTRACT', { nodeId: 'metric-buffer', toolName: 'fixture.buffer' })
  for (const field of ['sideEffects', 'authScope', 'resourceClass', 'idempotent']) {
    const contract = { ...lookupWorkflowToolContract('vector.buffer'), toolName: buffer.toolName }
    delete contract[field]
    refuses(draft, 'INVALID_WORKFLOW_CONTRACT', { nodeId: 'metric-buffer', path: field }, { lookupToolContract: () => contract })
  }
})

test('table ports pin a signed codec and operator before connecting their references and collection output', t => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-extension-ports-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { install, activate, extensions } = extensionFixture(root)
  const codec = install({ kind: 'codec', extension_id: 'decode', capability_tags: ['netcdf', 'hdf5', 'zarr'] })
  const operator = install()
  activate(codec, operator)
  const decodeParams = {
    format: 'netcdf', variable: 'temperature', time_slice: 0, level: 'none', crs: 'EPSG:4326', target_grid: 'native', params: { scale: 1 },
  }
  const draft = extensionWorkflow('gis_format_decode', decodeParams, 'decode')
  draft.nodes.push(
    { kind: 'input', nodeId: 'files', params: { dataType: 'workspace-file[]', batch: { keyFields: ['year', 'site'], sources: {
      source: { columns: { year: 'year', site: 'string', path: 'path' }, inputs: { input_path: 'path' },
        csv: 'year,site,path\n2025,north,north.nc\n2024,south,south.nc' },
    } } } },
    { kind: 'fan_out', nodeId: 'each', params: { dataType: 'workspace-file' } },
    { kind: 'tool', nodeId: 'operator', toolName: 'gis_extension_run_operator', params: { capability_tag: 'measure', params: { scale: 1 } } },
    { kind: 'output', nodeId: 'gather', params: { dataType: 'receipt-ref[]' } },
  )
  draft.edges = [
    { edgeId: 'source', fromNodeId: 'files', fromPort: 'output', toNodeId: 'each', toPort: 'input' },
    { edgeId: 'decode', fromNodeId: 'each', fromPort: 'output', toNodeId: 'decode', toPort: 'input_path' },
    { edgeId: 'call', fromNodeId: 'decode', fromPort: 'artifact_ref', toNodeId: 'operator', toPort: 'input' },
    { edgeId: 'gather', fromNodeId: 'operator', fromPort: 'receipt_ref', toNodeId: 'gather', toPort: 'input' },
  ]
  const options = { extensions }
  for (const format of ['netcdf', 'hdf5', 'zarr']) {
    decodeParams.format = format
    const compiled = compileGisWorkflowV2(draft, options)
    assert.equal(plan(compiled, 'decode').node.params.format, format)
    assert.equal(plan(compiled, 'decode').node.params.input_path, undefined)
    assert.deepEqual(plan(compiled, 'decode').extensionBinding, codec.binding)
    assert.deepEqual(plan(compiled, 'operator').extensionBinding, operator.binding)
    assert.equal(plan(compiled, 'decode').outputs.artifact_ref.dataType, 'workspace-file')
    assert.equal(plan(compiled, 'operator').outputs.receipt_ref.dataType, 'receipt-ref')
    assert.equal(plan(compiled, 'gather').collect, true)
    assert.deepEqual(compileGisWorkflowV2(compiled.workflow, { ...options, requireFrozenExtensions: true }), compiled)
  }
  delete decodeParams.format
  refuses(draft, 'AMBIGUOUS_FORMAT_REQUEST', { nodeId: 'decode', path: 'params.format' }, options)
  decodeParams.format = 'netcdf'
  decodeParams.input_path = 'literal.nc'
  refuses(draft, 'DUPLICATE_INPUT_BINDING', { nodeId: 'decode', port: 'input_path' }, options)
  delete decodeParams.input_path
  delete decodeParams.time_slice
  refuses(draft, 'AMBIGUOUS_FORMAT_REQUEST', { nodeId: 'decode', path: 'params.time_slice' }, options)

  const scalar = extensionWorkflow('gis_format_decode', { ...decodeParams, time_slice: 0, input_path: 'literal.nc' })
  const literal = compileGisWorkflowV2(scalar, options).nodePlans[0]
  assert.equal(literal.workflowContract.contractVersion, '0.1.0')
  assert.deepEqual(literal.workflowContract.inputs, [])
  assert.equal(literal.node.params.input_path, 'literal.nc')
  const unsigned = install({ kind: 'codec', extension_id: 'unsigned', version: '3', signed: false })
  activate(unsigned, operator)
  decodeParams.time_slice = 0
  decodeParams.codec_extension_id = 'unsigned'
  refuses(draft, 'EXTENSION_SNAPSHOT_INVALID', { nodeId: 'decode', path: 'extensionBinding' }, options)
})

test('propagates dirty nodes through parameters, assets, edges and completion evidence', () => {
  const original = workflow()
  const next = workflow()
  next.revision++
  node(next, 'metric-buffer').params.distance_m = 30
  const before = compileGisWorkflowV2(original)
  const updated = computeDirtyNodes(before, next)
  assert.deepEqual(updated.map(node => [node.nodeId, node.status, node.invalidationReasons]), [
    ['parcels', 'clean', []],
    ['reproject', 'clean', []],
    ['metric-buffer', 'dirty', ['params_changed']],
    ['result', 'dirty', ['upstream_dirty']],
  ])
  assert.equal(updated[0].nodeFingerprint, before.nodePlans[0].nodeFingerprint)
  assert.notEqual(updated[2].nodeFingerprint, before.nodePlans[2].nodeFingerprint)
  assert.notEqual(updated[3].nodeFingerprint, before.nodePlans[3].nodeFingerprint)

  const changedAsset = workflow()
  changedAsset.assetSnapshotDigest = 'a'.repeat(64)
  assert.ok(computeDirtyNodes(original, changedAsset).every(node => node.invalidationReasons.includes('asset_snapshot_changed')))

  const rewired = workflow()
  edge(rewired, 'publish').fromNodeId = 'reproject'
  assert.deepEqual(computeDirtyNodes(original, rewired).find(node => node.nodeId === 'result').invalidationReasons, ['edge_changed'])
  assert.notEqual(computeGraphDigest(original), computeGraphDigest(rewired))

  const moved = workflow()
  node(moved, 'reproject').ui = { x: 1, y: 2 }
  assert.ok(computeDirtyNodes(original, moved).every(node => node.status === 'clean'))
  const completed = Object.fromEntries(before.nodePlans.map(node => [node.node.nodeId, node.nodeFingerprint]))
  assert.ok(computeDirtyNodes(before, moved, completed).every(node => node.status === 'clean'))
  delete completed['metric-buffer']
  assert.deepEqual(computeDirtyNodes(before, moved, completed).slice(2).map(node => node.invalidationReasons),
    [['completion_missing'], ['upstream_dirty']])
  assert.throws(() => computeDirtyNodes(next, original), { code: 'STALE_REVISION' })
})

test('compares both contract versions when the earlier compiled plan is retained', () => {
  const draft = workflow()
  node(draft, 'metric-buffer').toolName = 'fixture.buffer'
  const custom = lookupWorkflowToolContract('vector.buffer')
  custom.toolName = 'fixture.buffer'
  const options = { lookupToolContract: () => custom }
  const original = compileGisWorkflowV2(draft, options)
  custom.contractVersion = '2'
  const next = compileGisWorkflowV2(draft, options)
  assert.notEqual(original.approvalDigests.graphDigest, next.approvalDigests.graphDigest)
  assert.deepEqual(computeDirtyNodes(original, next).map(node => node.invalidationReasons),
    [[], [], ['contract_changed'], ['upstream_dirty']])
})

test('fan-out ports validate a homogeneous collection without expanding it', () => {
  const draft = workflow()
  node(draft, 'parcels').params.dataType = 'vector[]'
  draft.nodes.push({ nodeId: 'each', kind: 'fan_out', params: { dataType: 'vector' } })
  edge(draft, 'prepare').fromNodeId = 'each'
  draft.edges.push({ edgeId: 'each', fromNodeId: 'parcels', fromPort: 'output', toNodeId: 'each', toPort: 'input' })
  assert.deepEqual(compileGisWorkflowV2(draft).order, ['parcels', 'each', 'reproject', 'metric-buffer', 'result'])
  node(draft, 'parcels').params.dataType = 'vector'
  refuses(draft, 'TYPE_MISMATCH', { nodeId: 'each', edgeId: 'each' })
})

test('all 27 tools owned by the 11 core catalog entries have explicit reviewed contracts', async (t) => {
  const ctx = new Context()
  const catalog = new GisPluginCatalog(ctx)
  t.after(() => ctx.fiber.dispose())
  let count = 0
  for (const owner of ['raster-io', 'raster-statistics', 'raster-algebra', 'raster-grid', 'vector-geometry',
    'vector-overlay', 'vector-spatial-join', 'coordinate', 'io-convert', 'asset-registry', 'hardware-advisor']) {
    const row = await catalog.getCatalogEntry('gis-' + owner)
    assert.ok(row.tools.length > 0)
    for (const { name } of row.tools) {
      const contract = lookupWorkflowToolContract(name)
      assert.equal(contract?.toolName, name)
      assert.equal(workflowToolContractSchema.safeParse(contract).success, true, name)
      count++
    }
  }
  assert.equal(count, 27)
  assert.equal(lookupWorkflowToolContract('constructor'), undefined)
  assert.equal(lookupWorkflowToolContract('gis-coordinate'), undefined)
})

test('every generated tool contract resolves under its audited registration', () => {
  for (const [name, expected] of Object.entries(generated)) {
    assert.ok(gisCapability(name), name)
    const actual = lookupWorkflowToolContract(name)
    if (workflowExtensionTool(name) && expected.contractVersion === '0.1.0') {
      assert.deepEqual({ ...actual, contractVersion: '0.1.0', inputs: [],
        outputs: actual.outputs.filter(port => port.name === 'result') }, expected)
      assert.equal(actual.contractVersion, '0.2.0')
    } else {
      assert.deepEqual(actual, expected)
    }
    assert.equal(workflowToolContractSchema.safeParse(actual).success, true, name)
    const budget = gisResourceBudget(name)
    if (budget) {
      assert.equal(budget.workload, actual.resourceClass, name)
      assert.equal(budget.training, false, name)
    }
  }
})

test('accepts a projected NDVI raster with a declared unitless data value', () => {
  const tool = 'raster.spectral_index'
  assert.equal(lookupWorkflowToolContract(tool)?.resourceClass, 'raster_heavy')
  const draft = { ...workflow(), nodes: [
    { kind: 'tool', nodeId: 'spectral', toolName: tool, params: { input: 'bands.tiff' },
      declaredCrs: 'EPSG:32654', declaredUnit: 'unitless' },
  ], edges: [] }
  assert.equal(plan(compileGisWorkflowV2(draft), 'spectral').outputs.indexRaster.unit, 'unitless')
  draft.nodes[0].declaredUnit = 'degree'
  refuses(draft, 'UNIT_MISMATCH')
})


test('all map and QGIS catalog tools resolve to reviewed contracts under their exact owners', async t => {
  const ctx = new Context()
  const catalog = new GisPluginCatalog(ctx)
  t.after(() => ctx.fiber.dispose())
  for (const [owner, rows] of Object.entries(cartography)) {
    const entry = await catalog.getCatalogEntry(owner)
    assert.deepEqual(entry.tools.map(({ name }) => name).sort(), Object.keys(rows).sort(), owner)
    for (const tool of Object.keys(rows)) {
      assert.equal(gisCapability(tool)?.id, owner)
      const contract = lookupWorkflowToolContract(tool)
      assert.equal(workflowToolContractSchema.safeParse(contract).success, true, tool)
      assert.equal(contract.toolName, tool)
    }
  }
})

const spatial = { declaredCrs: 'EPSG:26918', declaredUnit: 'meter' }
const input = (nodeId, dataType, fields, declaration = spatial) =>
  ({ kind: 'input', nodeId, params: { dataType, ...fields }, ...declaration })
const tool = (nodeId, toolName, params) => ({ kind: 'tool', nodeId, toolName, params })
const output = (nodeId, dataType) => ({ kind: 'output', nodeId, params: { dataType } })
const wire = (fromNodeId, toNodeId, toPort, fromPort = 'output') =>
  ({ edgeId: `${fromNodeId}-${toNodeId}-${toPort}`, fromNodeId, fromPort, toNodeId, toPort })
const zonal = { zoneLayer: 'parcels', zoneIdField: 'id', output: 'zones.json', bands: [1], statistics: ['mean'],
  weighting: 'COVERAGE_FRACTION', boundaryRule: 'EXACT_COVERAGE', nodataPolicy: 'EXCLUDE_DECLARED_NODATA_AND_MASK' }

test('compiles cleanup, QGIS Processing, zonal analysis and cartography into typed delivery outputs', () => {
  const draft = { ...workflow(), nodes: [
    input('parcels', 'vector', { path: 'parcels.gpkg' }),
    input('raster', 'raster', { path: 'elevation.tif' }),
    tool('clean', 'dataset.attributes.clean', { fieldMap: [], valueRules: [], output: 'clean.gpkg' }),
    tool('repair', 'gis_ext_qgis_processing.run', { algorithmId: 'native:fixgeometries', layer: 'parcels', output: 'repaired.gpkg' }),
    tool('zonal', 'raster.zonal_statistics', zonal),
    tool('layout', 'map.export_layout', { zoneLayer: 'parcels', zoneIdField: 'id', band: 1, output: 'layout.png' }),
    tool('produce', 'map.produce', { style: 'style.json', title: 'Parcels', output: 'map.png' }),
    output('layout-package', 'map-png'), output('map-package', 'map-png'),
  ], edges: [
    wire('parcels', 'clean', 'input'), wire('clean', 'repair', 'input'), wire('repair', 'zonal', 'zones'),
    wire('raster', 'zonal', 'raster'), wire('repair', 'layout', 'zones'), wire('zonal', 'layout', 'statistics'),
    wire('raster', 'produce', 'raster'), wire('repair', 'produce', 'overlay'),
    wire('layout', 'layout-package', 'input'), wire('produce', 'map-package', 'input'),
  ] }
  const compiled = compileGisWorkflowV2(draft)
  assert.deepEqual(plan(compiled, 'layout').outputs.output, { dataType: 'map-png', unit: 'unitless' })
  assert.equal(plan(compiled, 'repair').outputs.output.crs.id, spatial.declaredCrs)
  assert.equal(plan(compiled, 'produce').workflowContract.resourceClass, 'qgis_render')
  node(draft, 'repair').params.algorithmId = 'gdal:slope'
  refuses(draft, 'TYPE_MISMATCH', { nodeId: 'repair', port: 'input' })
  node(draft, 'repair').params.algorithmId = 'native:unregistered'
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'repair', path: 'params.algorithmId' })
})

test('uses the QGIS recipe target CRS and requires overlay bindings for mask recipes', () => {
  const draft = { ...workflow(), nodes: [
    input('source', 'vector', { path: 'in.gpkg' }),
    { ...tool('project', 'gis_ext_qgis_processing.run', { algorithmId: 'native:reprojectlayer',
      parameters: { TARGET_CRS: 'EPSG:4326' }, output: 'reprojected.gpkg' }), declaredUnit: 'degree' },
    { ...output('result', 'vector'), declaredCrs: 'EPSG:4326', declaredUnit: 'degree' },
  ], edges: [wire('source', 'project', 'input'), wire('project', 'result', 'input')] }
  assert.equal(plan(compileGisWorkflowV2(draft), 'project').outputs.output.crs.id, 'EPSG:4326')
  delete node(draft, 'project').params.parameters.TARGET_CRS
  refuses(draft, 'UNDECLARED_CRS', { nodeId: 'project', path: 'parameters.TARGET_CRS' })
  node(draft, 'project').params.algorithmId = 'native:clip'
  refuses(draft, 'MISSING_REQUIRED_INPUT', { nodeId: 'project', port: 'overlay' })
})

test('compiles a batch from a raster collection through a zonal operator and publication figures', async () => {
  const draft = { ...workflow(), nodes: [
    input('batch', 'raster[]', { items: ['first.tif', 'second.tif'] }),
    { kind: 'fan_out', nodeId: 'sample', params: { dataType: 'raster' } },
    input('zones', 'vector', { path: 'parcels.gpkg' }),
    tool('compute', 'raster.zonal_statistics', zonal),
    tool('figure', 'map.statistics.chart', { source: { type: 'density_scatter', selector: ['results'],
      fields: { x: 'count', y: 'mean' } }, title: 'Zonal means', xLabel: 'Pixels', yLabel: 'Mean',
    formats: ['png', 'svg', 'pdf'], output: 'runs/zonal-figure' }),
    output('publication', 'chart-artifact[]'),
  ], edges: [
    wire('batch', 'sample', 'input'), wire('sample', 'compute', 'raster'), wire('zones', 'compute', 'zones'),
    wire('compute', 'figure', 'sourcePath'), wire('figure', 'publication', 'input', 'outputs'),
  ] }
  const compiled = compileGisWorkflowV2(draft)
  assert.deepEqual(compiled.order, ['batch', 'zones', 'sample', 'compute', 'figure', 'publication'])
  assert.deepEqual(plan(compiled, 'figure').outputs.outputs, { dataType: 'chart-artifact[]', unit: 'unitless' })
  let dispatched
  const { ctx, agent } = inspectingDispatch(call => {
    dispatched = JSON.parse(call.arguments)
    return {}
  })
  agent.session.header = {}
  await runWorkflowNode(ctx, agent, { compiled, nodeId: 'figure', runId: 'batch-run', bindings: { sourcePath: 'zones.json' } },
    new AbortController().signal)
  assert.deepEqual(dispatched, { ...node(draft, 'figure').params, source: { ...node(draft, 'figure').params.source, path: 'zones.json' } })
  node(draft, 'figure').params.source.path = 'external.json'
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'figure', path: 'params.source' })
})
