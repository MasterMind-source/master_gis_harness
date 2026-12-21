/** Compile keyed aggregation workflows and validate their inline chart and comparison outputs. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chartRequest } from '../../map-statistics/src/chart-contract.ts'
import {
  compileGisWorkflowV2, computeDirtyNodes, describeWorkflowPorts, lookupWorkflowToolContract,
  reduceWorkflowItems, workflowReduceParamsSchema, WorkflowReduceError, WorkflowValidationError,
} from '../src/index.ts'

const edge = (edgeId, fromNodeId, fromPort, toNodeId, toPort) => ({ edgeId, fromNodeId, fromPort, toNodeId, toPort })
const port = (name, dataType) => ({ name, dataType, crsPolicy: 'not_spatial', unitPolicy: 'unitless' })
const options = {
  lookupToolContract: toolName => toolName === 'test.measure' ? {
    toolName, contractVersion: '1', inputs: [
      { ...port('file', 'workspace-file'), required: true }, port('secondFile', 'workspace-file'),
    ],
    outputs: [port('measurement', 'json')], sideEffects: 'read_only', authScope: 'workspace',
    resourceClass: 'standard', idempotent: true,
  } : undefined,
}

const figureParams = { title: 'Per-scene errors', xLabel: 'Scenes', yLabel: 'Error', output: 'runs/summary', formats: ['png'] }
const reduceParams = { strategy: 'numeric-summary', strategyVersion: 1, valueField: 'error' }

function workflow() {
  return {
    schemaVersion: 'gis-workflow.v2', workflowId: 'compare', name: 'Compare', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxNodes: 12, maxFanOutItems: 12, maxWallClockSec: 30, maxCpuThreads: 4, maxRamMiB: 512, allowGpu: false },
    nodes: [
      { kind: 'input', nodeId: 'scenes', params: { dataType: 'workspace-file[]', batch: {
        keyFields: ['scene'], sources: { scenes: {
          columns: { scene: 'string', file: 'path' }, inputs: { file: 'file' },
          rows: [{ scene: 'b', file: 'b.tif' }, { scene: 'a', file: 'a.tif' }],
        } },
      } } },
      { kind: 'fan_out', nodeId: 'each', params: { dataType: 'workspace-file' } },
      { kind: 'tool', nodeId: 'measure', toolName: 'test.measure', params: {} },
      { kind: 'reduce', nodeId: 'reduce', params: { ...reduceParams } },
      { kind: 'tool', nodeId: 'figure', toolName: 'map.statistics.chart', params: { ...figureParams } },
      { kind: 'output', nodeId: 'facts', params: { dataType: 'reduce-table' } },
    ],
    edges: [
      edge('a', 'scenes', 'output', 'each', 'input'), edge('b', 'each', 'output', 'measure', 'file'),
      edge('c', 'measure', 'measurement', 'reduce', 'input'), edge('d', 'reduce', 'chart', 'figure', 'chart'),
      edge('e', 'reduce', 'table', 'facts', 'input'),
    ],
  }
}

const compile = draft => compileGisWorkflowV2(draft, options)
const plan = (compiled, id) => compiled.nodePlans.find(plan => plan.node.nodeId === id)
const reduction = compiled => plan(compiled, 'reduce')
const params = draft => draft.nodes.find(node => node.nodeId === 'reduce').params

function refuses(draft, code, details = {}) {
  assert.throws(() => compile(draft), error => {
    assert.ok(error instanceof WorkflowValidationError)
    assert.equal(error.code, code)
    for (const [key, value] of Object.entries(details)) assert.equal(error.diagnostic[key], value)
    return true
  })
}

test('compiles one keyed fan-out into reduce and binds its inline chart and table ports', () => {
  const compiled = compile(workflow())
  assert.deepEqual(compiled.order, ['scenes', 'each', 'measure', 'reduce', 'figure', 'facts'])
  const reduce = reduction(compiled)
  assert.equal(reduce.collect, true)
  assert.deepEqual(reduce.reduce, { fanOutNodeId: 'each', batchNodeId: 'scenes' })
  assert.deepEqual(reduce.incoming, [edge('c', 'measure', 'measurement', 'reduce', 'input')])
  assert.deepEqual(reduce.outputs, {
    chart: { dataType: 'chart-data', unit: 'unitless' },
    summary: { dataType: 'reduce-summary', unit: 'unitless' },
    table: { dataType: 'reduce-table', unit: 'unitless' },
  })
  assert.deepEqual(describeWorkflowPorts(reduce.node, undefined).outputs[0],
    lookupWorkflowToolContract('map.statistics.chart').inputs.find(port => port.name === 'chart'))
  assert.deepEqual(reduce.node.params.skipPolicy, { skipBusinessErrors: [], allowAllSkipped: false })
  assert.ok(Object.isFrozen(reduce.node.params.skipPolicy))

  const result = reduceWorkflowItems(reduce.node.params, {
    completed: [{ itemKey: '["a"]', value: { error: -0.5 } }, { itemKey: '["b"]', value: { error: 1 } }], skipped: [],
  })
  assert.deepEqual(chartRequest.parse({ ...plan(compiled, 'figure').node.params, chart: result.chart }).chart, result.chart)
})

test('reduce clears the parent fan-out scope for downstream nodes', () => {
  const draft = workflow()
  draft.nodes.push({ kind: 'reduce', nodeId: 'second', params: { ...reduceParams } })
  draft.edges.push(edge('f', 'reduce', 'summary', 'second', 'input'))
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'second', port: 'input' })
})

test('rejects self-loops and cycles through reduce', () => {
  const draft = workflow()
  draft.edges.splice(2, 1, edge('c', 'reduce', 'summary', 'reduce', 'input'))
  refuses(draft, 'CYCLE_DETECTED')
  draft.edges.splice(2, 1, edge('c', 'measure', 'measurement', 'reduce', 'input'))
  draft.edges.push(edge('cycle', 'reduce', 'table', 'measure', 'secondFile'))
  refuses(draft, 'CYCLE_DETECTED')
})

test('rejects missing parents, ordinary scalar parents and positional fan-out parents', () => {
  const draft = workflow()
  draft.edges.splice(2, 1)
  refuses(draft, 'MISSING_REQUIRED_INPUT', { nodeId: 'reduce', port: 'input' })
  draft.nodes.push({ kind: 'input', nodeId: 'literal', params: { dataType: 'json', value: 1 } })
  draft.edges.push(edge('c', 'literal', 'output', 'reduce', 'input'))
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'reduce', edgeId: 'c' })

  const positional = workflow()
  positional.nodes[0].params = { dataType: 'workspace-file[]', items: ['a.tif', 'b.tif'] }
  refuses(positional, 'INVALID_WORKFLOW', { nodeId: 'reduce', edgeId: 'c' })
})

test('rejects two direct parents and ambiguity inherited through one parent', () => {
  const draft = workflow()
  draft.nodes.push({ kind: 'fan_out', nodeId: 'eachOther', params: { dataType: 'workspace-file' } })
  draft.edges.push(edge('second-fan', 'scenes', 'output', 'eachOther', 'input'))
  draft.edges.push(edge('second-parent', 'eachOther', 'output', 'reduce', 'input'))
  refuses(draft, 'DUPLICATE_INPUT_BINDING', { nodeId: 'reduce', port: 'input' })
  draft.edges.at(-1).toPort = 'secondInput'
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'reduce', port: 'input' })
  draft.edges.splice(-1, 1, edge('second-parent', 'eachOther', 'output', 'measure', 'secondFile'))
  refuses(draft, 'INVALID_WORKFLOW', { nodeId: 'reduce', port: 'input' })
})

test('a keyed source must offer one scalar JSON value per item', () => {
  const draft = workflow()
  draft.edges[2] = edge('c', 'each', 'output', 'reduce', 'input')
  refuses(draft, 'TYPE_MISMATCH', { nodeId: 'reduce', edgeId: 'c' })
})

test('rejects unknown strategies and versions, arbitrary code and unclassified skip codes', () => {
  for (const invalid of [
    { strategy: 'arbitrary-expression' }, { strategyVersion: 3 }, { strategyVersion: '1' },
    { code: 'return 4' }, { valueField: 'nested.field' },
    { skipPolicy: { skipBusinessErrors: ['TIMEOUT'] } },
    { skipPolicy: { skipBusinessErrors: ['BUSINESS_INFRASTRUCTURE_DOWN'] } },
    { skipPolicy: { skipBusinessErrors: ['BUSINESS_DATA_EMPTY', 'BUSINESS_DATA_EMPTY'] } },
    { skipPolicy: { allowAllSkipped: 'yes' } },
  ]) {
    const draft = workflow()
    Object.assign(params(draft), invalid)
    refuses(draft, 'INVALID_WORKFLOW')
  }
})

test('strategy version and skip policy change approval and reuse identities', () => {
  const base = compile(workflow())
  for (const patch of [{ strategyVersion: 2 }, { skipPolicy: { allowAllSkipped: true } },
    { skipPolicy: { skipBusinessErrors: ['BUSINESS_DATA_EMPTY'] } }]) {
    const draft = workflow()
    draft.revision += 1
    Object.assign(params(draft), patch)
    const next = compile(draft)
    assert.notEqual(next.approvalDigests.graphDigest, base.approvalDigests.graphDigest)
    assert.notEqual(next.approvalDigests.paramsDigest, base.approvalDigests.paramsDigest)
    for (const id of ['reduce', 'figure', 'facts']) {
      assert.notEqual(plan(next, id).nodeFingerprint, plan(base, id).nodeFingerprint)
    }
    assert.equal(plan(next, 'measure').nodeFingerprint, plan(base, 'measure').nodeFingerprint)
    assert.deepEqual(computeDirtyNodes(base, next).filter(node => node.status === 'dirty').map(node => node.nodeId),
      ['reduce', 'figure', 'facts'])
  }

  const canonical = workflow()
  params(canonical).skipPolicy = { skipBusinessErrors: ['BUSINESS_DATA_EMPTY', 'BUSINESS_NO_VALID_PIXELS'] }
  const reordered = structuredClone(canonical)
  params(reordered).skipPolicy.skipBusinessErrors.reverse()
  params(reordered).skipPolicy.allowAllSkipped = false
  reordered.nodes.reverse()
  reordered.edges.reverse()
  assert.deepEqual(compile(canonical).approvalDigests, compile(reordered).approvalDigests)
  assert.equal(reduction(compile(canonical)).nodeFingerprint, reduction(compile(reordered)).nodeFingerprint)
})

test('aggregates in key order and propagates sampled and truncated evidence outside the chart payload', () => {
  const config = workflowReduceParamsSchema.parse({ ...reduceParams, strategyVersion: 2,
    skipPolicy: { skipBusinessErrors: ['BUSINESS_DATA_EMPTY'] } })
  const completed = [
    { itemKey: '["b"]', value: { error: 5 }, sampled: true },
    { itemKey: '["a"]', value: { error: 1 }, truncated: true },
    { itemKey: '["d"]', value: { error: 7 } },
  ]
  const skipped = [{ itemKey: '["c"]', code: 'BUSINESS_DATA_EMPTY' }]
  const result = reduceWorkflowItems(config, { completed, skipped })
  assert.deepEqual(result, reduceWorkflowItems(config, { completed: completed.toReversed(), skipped }))
  assert.deepEqual(result.chart, { type: 'box_plot', groups: [{ name: 'Values', values: [1, 5, 7] }] })
  assert.deepEqual(result.summary, {
    strategy: 'numeric-summary', strategyVersion: 2, valueField: 'error', sampled: true, truncated: true,
    completedCount: 3, skippedCount: 1, chartTruncated: false, min: 1, max: 7, mean: 13 / 3, median: 5,
  })
  assert.deepEqual(result.table, { sampled: true, truncated: true, rows: [
    { itemKey: '["a"]', status: 'completed', value: 1, sampled: false, truncated: true },
    { itemKey: '["b"]', status: 'completed', value: 5, sampled: true, truncated: false },
    { itemKey: '["c"]', status: 'skipped', code: 'BUSINESS_DATA_EMPTY' },
    { itemKey: '["d"]', status: 'completed', value: 7, sampled: false, truncated: false },
  ] })
  assert.ok(reduceWorkflowItems(config, { completed: [completed[2]], skipped: [], sampled: true }).summary.sampled)
  assert.ok(reduceWorkflowItems(config, { completed: [completed[2]], skipped: [], truncated: true }).table.truncated)
})

test('chart truncation preserves complete summary and table facts', () => {
  const config = workflowReduceParamsSchema.parse({ strategy: 'numeric-summary', strategyVersion: 1 })
  const completed = Array.from({ length: 10_001 }, (_, value) => ({ itemKey: String(value).padStart(5, '0'), value }))
  const result = reduceWorkflowItems(config, { completed: completed.reverse(), skipped: [] })
  assert.equal(result.chart.groups[0].values.at(-1), 9999)
  assert.ok(chartRequest.safeParse({ ...figureParams, chart: result.chart }).success)
  assert.deepEqual(result.summary, {
    strategy: 'numeric-summary', strategyVersion: 1, sampled: false, truncated: false,
    completedCount: 10_001, skippedCount: 0, chartTruncated: true, min: 0, max: 10_000, mean: 5_000,
  })
  assert.equal(result.table.rows.length, 10_001)
})

test('runtime refuses unapproved skips and invalid checkpoints, and requires opt-in for all-skipped results', () => {
  const config = workflowReduceParamsSchema.parse(reduceParams)
  const skipped = [{ itemKey: '["a"]', code: 'BUSINESS_DATA_EMPTY' }]
  const refuse = (input, code, params = config) =>
    assert.throws(() => reduceWorkflowItems(params, input), { name: WorkflowReduceError.name, code })
  refuse({ completed: [], skipped }, 'UNAPPROVED_REDUCE_SKIP')
  const allowed = workflowReduceParamsSchema.parse({ ...reduceParams,
    skipPolicy: { skipBusinessErrors: ['BUSINESS_DATA_EMPTY'] } })
  refuse({ completed: [], skipped }, 'ALL_REDUCE_ITEMS_SKIPPED', allowed)
  refuse({ completed: [], skipped: [{ ...skipped[0], code: 'TIMEOUT' }] }, 'INVALID_REDUCE_INPUT', allowed)
  refuse({ completed: [], skipped: [] }, 'INVALID_REDUCE_INPUT', allowed)
  refuse({ completed: [{ itemKey: '["a"]', value: { error: 1 } }], skipped }, 'INVALID_REDUCE_INPUT', allowed)
  for (const value of [{}, { error: Infinity }, { error: '1' }, { error: 1e101 }, Object.create({ error: 1 })]) {
    refuse({ completed: [{ itemKey: '["a"]', value }], skipped: [] }, 'INVALID_REDUCE_INPUT', allowed)
  }

  const allSkipped = reduceWorkflowItems({ ...allowed, skipPolicy: { ...allowed.skipPolicy, allowAllSkipped: true } },
    { completed: [], skipped })
  assert.equal(allSkipped.chart, null)
  assert.equal(allSkipped.summary.mean, null)
  assert.equal(allSkipped.summary.completedCount, 0)
  assert.equal(allSkipped.summary.skippedCount, 1)
  assert.deepEqual(allSkipped.table.rows, [{ ...skipped[0], status: 'skipped' }])
})
