import assert from 'node:assert/strict'
import { test } from 'node:test'
import { valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { floodTool, outputSchema, parseReceipt } from '../src/schema.ts'
import { governance, workflowContract } from '../src/v8.ts'

const file = (path, mediaType) => ({ path, sha256: 'a'.repeat(64), sizeBytes: 7, ...(mediaType && { mediaType }) })
const identity = { sessionId: 'session', callId: 'call' }
const crs = 'EPSG:32632'
const request = { tool: floodTool, args: {
  model: 'connected_static_water_level', dem: 'dem.tif', target_water_level: 10, output_dir: 'run',
  seed: { x: 115, y: 85, crs, source_ref: 'survey' },
  vertical_reference: { vertical_unit: 'm', vertical_datum: 'local', horizontal_crs: crs, source_ref: 'survey' },
  neighbourhood: 'eight_connected', mask_policy: 'preserve_dem_valid_mask', resource_profile: 'deployment_default',
} }
const limits = { maxFileBytes: 100, maxOutputBytes: 100, maxCells: 16 }
const reply = {
  ...identity, success: true, tool: floodTool, plugin: 'gis-hydro-flood', pluginVersion: '1.0.0',
  model: request.args.model, method: 'GRASS r.lake 8.4.1', source: file('dem.tif'),
  grid: { width: 4, height: 4, crs, geotransform: [100, 10, 0, 100, 0, -10], pixelAreaM2: 100 },
  scenario: { targetWaterLevel: 10, verticalUnit: 'm', verticalDatum: 'local', seedX: 115, seedY: 85,
    row: 1, column: 1, snapDistancePixel: 0, connectivity: 'eight_connected' },
  outputs: {
    wetMask: file('run/wet-mask.tif', 'image/tiff'), relativeDepth: file('run/depth.tif', 'image/tiff'),
    manifest: file('run/manifest.json', 'application/json'), qc: file('run/qc.json', 'application/json'),
  },
  summary: { validCellCount: 15, wettedCellCount: 4, wettedAreaM2: 400, maxDepth: 6, depthUnit: 'm' },
  qc: { status: 'PASSED', readbackPassed: true, gridUnchanged: true, wetMaskDomainChecked: true,
    depthDomainChecked: true, seedChecked: true, boundaryTruncated: true },
  limitations: [], execution: { state: 'completed' },
}

test('flood receipt binds depth and rejects contradictions in grid, datum, seed and counts', () => {
  assert.doesNotThrow(() => valueSchemaSpecToJsonSchema(outputSchema))
  const result = parseReceipt(reply, request, identity, limits)
  assert.equal(result.receiptVersion, 'gis.receipt.v2')
  assert.deepEqual(result.output, reply.outputs.relativeDepth)
  assert.equal(result.verifiedFacts.find(fact => fact.name === 'wettedAreaM2').value, 400)
  assert.ok(result.verifiedFacts.every(fact => fact.readbackHash === result.output.sha256))
  assert.equal(workflowContract.outputs[0].sameAsInput, 'dem')
  assert.deepEqual(governance, { workload: 'raster_heavy', cpuThreads: 1 })
  for (const mutation of [
    { scenario: { ...reply.scenario, column: 2 } },
    { scenario: { ...reply.scenario, verticalDatum: 'different' } },
    { grid: { ...reply.grid, crs: 'EPSG:4326' } },
    { summary: { ...reply.summary, wettedAreaM2: 390 } },
    { summary: { ...reply.summary, validCellCount: 17 } },
    { outputs: { ...reply.outputs, relativeDepth: file('/elsewhere.tif', 'image/tiff') } },
  ]) assert.throws(() => parseReceipt({ ...reply, ...mutation }, request, identity, limits), /CONTRACT/)
})
