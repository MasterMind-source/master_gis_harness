/** Workflow JSON, reviewed contracts and revision reuse through the package's source entry. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import GisPluginCatalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import {
  compileGisWorkflowV2, computeApprovalDigests, computeBudgetDigest, computeDirtyNodes, computeGraphDigest,
  computeParamsDigest, gisWorkflowV2Schema, lookupWorkflowToolContract, WorkflowValidationError,
} from '../src/index.ts'
import { workflowToolContractSchema } from '../src/workflow-contracts.ts'
import generated from '../src/workflow-contracts.generated.ts'
import { gisCapability, gisResourceBudget } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

const fixture = new URL('./fixtures/gis-workflow.v2.json', import.meta.url)
const workflow = () => JSON.parse(readFileSync(fixture, 'utf8'))
const node = (graph, id) => graph.nodes.find(node => node.nodeId === id)
const edge = (graph, id) => graph.edges.find(edge => edge.edgeId === id)
const plan = (compiled, id) => compiled.nodePlans.find(plan => plan.node.nodeId === id)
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

test('all 26 tools owned by the 11 core catalog entries have explicit reviewed contracts', async (t) => {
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
  assert.equal(count, 26)
  assert.equal(lookupWorkflowToolContract('constructor'), undefined)
  assert.equal(lookupWorkflowToolContract('gis-coordinate'), undefined)
  const draft = workflow()
  node(draft, 'metric-buffer').toolName = (await catalog.getCatalogEntry('gis-ext-qgis-processing')).tools[0].name
  refuses(draft, 'UNDECLARED_WORKFLOW_CONTRACT', { nodeId: 'metric-buffer' })
})

test('every generated tool contract resolves under its audited registration', () => {
  for (const [name, expected] of Object.entries(generated)) {
    assert.ok(gisCapability(name), name)
    const actual = lookupWorkflowToolContract(name)
    assert.deepEqual(actual, expected)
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
