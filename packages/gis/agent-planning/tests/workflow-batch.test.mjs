/** Collection preflight through the public V2 compiler. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileGisWorkflowV2, WorkflowValidationError } from '../src/index.ts'

function manifest() {
  const keys = { product: 'string', year: 'year', region: 'string' }
  return {
    keyFields: Object.keys(keys),
    sources: {
      scene: {
        columns: { ...keys, file: 'path', band: 'integer', gain: 'number', label: 'string' },
        inputs: { red: 'file' },
        csv: '\uFEFFproduct,year,region,file,band,gain,label\r\n' +
          'S2,2025, South ,southern.tif,02,1.5e-1,"tile ""B""\r\nrow"\r\n' +
          'S2,2025,North,"north,1.tif",1,0.2,plain\r\n',
      },
      tiles: {
        columns: { ...keys, file: 'path', mask: 'resource' },
        inputs: { nir: 'file', quality: 'mask' },
        rows: [
          { product: 'S2', year: 2025, region: 'North', file: 'north.tif', mask: 'asset:n' },
          { product: 'S2', year: '2025', region: 'South', file: 'south.tif', mask: 'asset:s' },
        ],
      },
    },
    outputs: { image: '{product}/{year}/{region}_ndvi.tif', stats: '{product}_{region}_{scene.band}.csv' },
  }
}

function workflow(batch) {
  return {
    schemaVersion: 'gis-workflow.v2', workflowId: 'pairs', name: 'Pairs', revision: 1, assetSnapshotDigest: 'none',
    budget: { maxNodes: 5, maxFanOutItems: 5, maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false },
    nodes: [
      { kind: 'input', nodeId: 'files', params: { dataType: 'scene[]', batch } },
      { kind: 'fan_out', nodeId: 'each', params: { dataType: 'scene' } },
    ],
    edges: [{ edgeId: 'in', fromNodeId: 'files', fromPort: 'output', toNodeId: 'each', toPort: 'input' }],
  }
}

const compile = batch => compileGisWorkflowV2(workflow(batch)).nodePlans[0].batch.samples
function refuses(batch, code, expected = {}) {
  assert.throws(() => compile(batch), error => {
    assert.ok(error instanceof WorkflowValidationError)
    assert.equal(error.code, code, error.message)
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(error.diagnostic[key], value, key)
    return true
  })
}

for (const format of ['csv', 'rows']) {
  const marker = 'synthetic-compile-marker-' + format
  const table = {
    columns: { station: 'string', file: 'path', api_key: 'resource' },
    inputs: { data: 'file' },
    ...(format === 'csv' ? { csv: 'station,file,api_key\nS1,one.tif,' + marker }
      : { rows: [{ station: 'S1', file: 'one.tif', api_key: marker }] }),
  }
  const batch = { keyFields: ['station'], sources: { survey: table }, outputs: { image: '{station}.tif' } }
  test(format + ' accepts a credential column that stays in the source table', () => {
    const [sample] = compile(batch)
    assert.equal(sample.fields.survey.api_key, marker)
    assert.equal(sample.itemKey, '{"station":"S1"}')
    assert.deepEqual(sample.inputs, { data: 'one.tif' })
    assert.deepEqual(sample.outputs, { image: 'S1.tif' })
  })

  test(format + ' refuses a credential column mapped to an ordinary input slot', () => {
    const draft = { ...batch, sources: { survey: { ...table, inputs: { data: 'api_key' } } } }
    refuses(draft, 'INVALID_BATCH_FIELD', { source: 'survey', port: 'data', path: 'api_key' })
  })

  test(format + ' refuses credential columns in composite keys and output templates', () => {
    refuses({ ...batch, keyFields: ['station', 'api_key'] }, 'INVALID_BATCH_FIELD', { path: 'params.batch.keyFields.api_key' })
    for (const field of ['api_key', 'survey.api_key']) {
      refuses({ ...batch, outputs: { image: '{' + field + '}.tif' } }, 'INVALID_OUTPUT_TEMPLATE', { port: 'image', path: field })
    }
  })
}

test('CSV and manifest tables join by typed product, year and region and render distinct output slots', () => {
  const batch = manifest()
  const [north, south] = compile(batch)
  assert.equal(north.itemKey, '{"product":"S2","region":"North","year":2025}')
  assert.deepEqual(north.inputs, { red: 'north,1.tif', nir: 'north.tif', quality: 'asset:n' })
  assert.deepEqual(south.inputs, { red: 'southern.tif', nir: 'south.tif', quality: 'asset:s' })
  assert.deepEqual(south.fields.scene, {
    product: 'S2', region: 'South', year: 2025, file: 'southern.tif', band: 2, gain: 0.15, label: 'tile "B"\nrow',
  })
  assert.deepEqual(south.outputs, { image: 'S2/2025/South_ndvi.tif', stats: 'S2_South_2.csv' })
  assert.ok(Object.isFrozen(north.inputs))
  assert.ok(Object.isFrozen(north.fields.tiles))
  assert.match(south.inputDigest, /^[0-9a-f]{64}$/u)
  assert.notEqual(south.inputDigest, north.inputDigest)
})

test('sample identity survives reordered sources, rows, key fields and equivalent typed CSV values', () => {
  const batch = manifest()
  const expected = compile(batch)
  const { scene, tiles } = batch.sources
  delete scene.csv
  scene.rows = expected.map(sample => sample.fields.scene)
  tiles.rows.reverse()
  batch.sources = { tiles, scene }
  batch.keyFields.reverse()
  assert.deepEqual(compile(batch), expected)
  tiles.rows[0].file = 'rebound.tif'
  const [north, south] = compile(batch)
  assert.deepEqual(north, expected[0])
  assert.equal(south.itemKey, expected[1].itemKey)
  assert.notEqual(south.inputDigest, expected[1].inputDigest)
  batch.outputs.image = '{year}/{region}.tif'
  assert.equal(compile(batch)[1].inputDigest, south.inputDigest)
})

test('single table keys distinguish names containing separators and normalize typed site records', () => {
  const batch = {
    keyFields: ['product', 'year', 'site', 'orbit'],
    sources: { main: {
      columns: { product: 'string', year: 'year', site: 'string', orbit: 'integer', left: 'path', right: 'path' },
      inputs: { red: 'left', nir: 'right' },
      rows: [
        { product: 'A_2025', year: '2025', site: 'B', orbit: '01', left: 'a.tif', right: 'b.tif' },
        { product: 'A', year: 2025, site: '2025_B', orbit: 1, left: 'c.tif', right: 'd.tif' },
      ],
    } },
  }
  const samples = compile(batch)
  assert.equal(new Set(samples.map(sample => sample.itemKey)).size, 2)
  assert.deepEqual(samples[0].inputs, { red: 'c.tif', nir: 'd.tif' })
  batch.outputs = { report: '{product}_{year}_{site}.csv' }
  refuses(batch, 'OUTPUT_PATH_CONFLICT', { path: 'A_2025_2025_B.csv', row: 1 })
})

test('missing keys, files, slot declarations and duplicate slots report their source', () => {
  const batch = manifest()
  const { tiles } = batch.sources
  for (const [field, value] of [['region', '  '], ['file', null], ['mask', '']]) {
    const previous = tiles.rows[0][field]
    tiles.rows[0][field] = value
    refuses(batch, 'MISSING_BATCH_FIELD', { source: 'tiles', row: 1, path: field })
    tiles.rows[0][field] = previous
  }
  delete tiles.rows[1].year
  refuses(batch, 'MISSING_BATCH_FIELD', { source: 'tiles', row: 2, path: 'year' })
  tiles.inputs.red = 'file'
  refuses(batch, 'DUPLICATE_INPUT_BINDING', { port: 'red' })
  tiles.inputs = { nir: 'absent' }
  refuses(batch, 'MISSING_REQUIRED_INPUT', { port: 'nir', path: 'absent' })
  tiles.inputs = {}
  refuses(batch, 'MISSING_REQUIRED_INPUT', { source: 'tiles' })
  delete tiles.columns.region
  refuses(batch, 'MISSING_BATCH_FIELD', { source: 'tiles', path: 'region' })
})

test('invalid typed values, source paths and CSV syntax fail before fan-out', () => {
  for (const [from, to, path] of [
    ['2025', '25', 'year'], ['02,1.', '2.1,1.', 'band'], ['02,1.', '9007199254740992,1.', 'band'],
    ['1.5e-1', '1e999', 'gain'], ['southern.tif', '../south.tif', 'file'],
  ]) {
    const batch = manifest()
    batch.sources.scene.csv = batch.sources.scene.csv.replace(from, to)
    refuses(batch, 'INVALID_BATCH_FIELD', { row: 2, path })
  }
  for (const csv of ['file,file\na,b', 'file\n"abc', 'file\na"b', 'file\n"x"y', 'file\na,b']) {
    const batch = manifest()
    batch.sources.scene.csv = csv
    refuses(batch, 'INVALID_BATCH_CSV', { source: 'scene' })
  }
})

test('duplicate and unmatched keys identify physical CSV lines and manifest rows on either side', () => {
  const batch = manifest()
  const { scene, tiles } = batch.sources
  const key = '{"product":"S2","region":"South","year":2025}'
  scene.csv = scene.csv.replace('North', 'South')
  refuses(batch, 'DUPLICATE_BATCH_KEY', { itemKey: key, row: 4,
    conflict: { nodeId: 'files', source: 'scene', row: 2, itemKey: key } })
  scene.csv = manifest().sources.scene.csv
  tiles.rows.pop()
  refuses(batch, 'UNMATCHED_BATCH_KEY', { source: 'scene', row: 2, itemKey: key, path: 'tiles' })
  tiles.rows[0].year = 2024
  refuses(batch, 'UNMATCHED_BATCH_KEY', { source: 'tiles', row: 1, path: 'scene' })
})

test('template variables must resolve unambiguously and render safe workspace paths', () => {
  const batch = manifest()
  for (const image of ['{unknown}.tif', '{file}.tif', '{year', '{}', '{bad.region}', '{{year}}']) {
    batch.outputs.image = image
    refuses(batch, 'INVALID_OUTPUT_TEMPLATE')
  }
  for (const image of ['../file', 'a/./b', 'a//b', '/root', 'C:/file', 'a\\b', 'a/', '', 'a/ /b', 'a/../b']) {
    batch.outputs.image = image
    refuses(batch, 'INVALID_OUTPUT_PATH')
  }
  batch.outputs.image = 'results/{region}/a.tif'
  batch.sources.scene.csv = batch.sources.scene.csv.replace('North', '..')
  batch.sources.tiles.rows[0].region = '..'
  refuses(batch, 'INVALID_OUTPUT_PATH')
})

test('output ownership spans samples, slots and separate collection nodes in the same workflow', () => {
  const batch = manifest()
  batch.outputs.image = '{year}.tif'
  refuses(batch, 'OUTPUT_PATH_CONFLICT', { path: '2025.tif', row: 2 })
  batch.outputs.image = batch.outputs.stats
  refuses(batch, 'OUTPUT_PATH_CONFLICT', { row: 4 })
  const draft = workflow(manifest())
  draft.nodes.push({ ...draft.nodes[0], nodeId: 'more' })
  assert.throws(() => compileGisWorkflowV2(draft), { code: 'OUTPUT_PATH_CONFLICT' })
})

test('the compiler enforces collection budgets, exclusive source formats and approval identity', () => {
  const draft = workflow(manifest())
  const first = compileGisWorkflowV2(draft)
  draft.nodes[0].params.batch.outputs.image = '{region}.tif'
  const second = compileGisWorkflowV2(draft)
  assert.notEqual(first.approvalDigests.paramsDigest, second.approvalDigests.paramsDigest)
  assert.notEqual(first.nodePlans[1].nodeFingerprint, second.nodePlans[1].nodeFingerprint)
  draft.budget.maxFanOutItems = 1
  assert.throws(() => compileGisWorkflowV2(draft), { code: 'BUDGET_EXCEEDED' })
  draft.nodes[0].params.items = []
  assert.throws(() => compileGisWorkflowV2(draft), { code: 'INVALID_BATCH' })
  const batch = manifest()
  batch.sources.tiles.csv = 'file'
  refuses(batch, 'INVALID_BATCH')
})

test('slot type and column selection bind the digest even when their current values are equal', () => {
  const batch = manifest()
  const { tiles } = batch.sources
  for (const row of tiles.rows) row.mask = row.file
  const original = compileGisWorkflowV2(workflow(batch)).nodePlans[0].batch
  assert.deepEqual(original.slots.quality, { source: 'tiles', field: 'mask', type: 'resource' })
  tiles.columns.mask = 'path'
  const [changed] = compile(batch)
  assert.deepEqual(changed.inputs, original.samples[0].inputs)
  assert.notEqual(changed.inputDigest, original.samples[0].inputDigest)
  tiles.inputs.quality = 'file'
  assert.notEqual(compile(batch)[0].inputDigest, changed.inputDigest)
  tiles.columns.year = 'integer'
  refuses(batch, 'TYPE_MISMATCH', { path: 'year', source: 'tiles' })
})
