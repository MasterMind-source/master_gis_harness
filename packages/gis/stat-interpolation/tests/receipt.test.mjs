import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSpec } from '../src/schema.ts'
import { artifactReceipt } from '../src/v8.ts'

const schema = valueSchemaSpecToJsonSchema(outputSpec.schema)
const predicted = { test_count: 1, predicted_count: 1, unpredicted_count: 0, coverage: 1, rmse: 2, mae: 2, bias: -2 }
const empty = { test_count: 1, predicted_count: 0, unpredicted_count: 1, coverage: 0, rmse: null, mae: null, bias: null }
const output = { path: 'prediction.tif', sizeBytes: 2048, sha256: 'c'.repeat(64), mediaType: 'image/tiff' }
const receipt = {
  ...artifactReceipt(output, [
    ['validCells', 4, 'cells', 'Predicted cells reopened from GeoTIFF', 'validCells'],
    ['nodataCells', 12, 'cells', 'NoData cells reopened from GeoTIFF', 'totalCells-validCells'],
  ]),
  tool: 'spatial.interpolate', plugin: 'gis-stat-interpolation', pluginVersion: '0.2.2-rc.1',
  sessionId: 'session', callId: 'idw',
  status: 'exploratory', backend: 'gdal_grid:invdistnn', backendVersion: '3.11.5', runId: 'example',
  prediction: 'prediction.tif', validation: 'validation.json', manifest: 'run-manifest.json', summary: 'summary.json',
  manifestSha256: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), validCells: 4, totalCells: 16, coverage: 2 / 3,
  cv: {
    scheme: 'spatial_block', unit: 'm', folds: 3,
    metrics: { ...predicted, test_count: 3, predicted_count: 2, unpredicted_count: 1, coverage: 2 / 3 },
    per_fold: [predicted, empty, predicted].map((m, fold_id) => ({ fold_id, train_count: 2, ...m })),
  },
}

test('Session text preserves signed bias, empty-fold nulls and separate grid counts', () => {
  assert.deepEqual(validateJsonSchemaValue(schema, receipt), [])
  const [part] = outputSpec.render({}, receipt)
  assert.equal(part.type, 'text')
  assert.deepEqual(JSON.parse(part.text), receipt)
})

test('the closed receipt rejects missing metrics, non-numeric errors and block assignments', () => {
  for (const change of [
    v => delete v.callId,
    v => delete v.verifiedFacts,
    v => delete v.cv,
    v => delete v.cv.metrics.mae,
    v => { v.cv.metrics.rmse = null },
    v => { v.cv.per_fold[0].bias = 'unknown' },
    v => { v.cv.per_fold[0].blocks = [[1, 2]] },
    v => { v.cv.per_fold[0].predicted_count = 1.5 },
    v => delete v.totalCells,
  ]) {
    const bad = structuredClone(receipt)
    change(bad)
    assert.ok(validateJsonSchemaValue(schema, bad).length > 0)
  }
})
