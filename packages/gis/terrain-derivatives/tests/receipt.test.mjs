import assert from 'node:assert/strict'
import { test } from 'node:test'
import { valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSchema, parseReceipt, terrainTool } from '../src/schema.ts'
import { governance, workflowContract } from '../src/v8.ts'

const identity = { sessionId: 'session', callId: 'call' }
const crs = 'EPSG:32632'
const request = { tool: terrainTool, args: {
  dem: 'dem.tif', output: 'slope.tif', operation: 'slope', vertical_unit_to_metre: 1, horizontal_crs: crs,
} }
const limits = { gdalVersion: '3.11.5', maxFileBytes: 100, maxOutputBytes: 100, maxCells: 16 }
const reply = {
  ...identity, success: true, tool: terrainTool, plugin: 'gis-terrain-derivatives', pluginVersion: '1.1.0',
  operation: 'slope', backend: { name: 'GDAL', gdalVersion: limits.gdalVersion, algorithm: 'Horn' },
  source: { path: 'dem.tif', sha256: '1'.repeat(64), sizeBytes: 10 },
  output: { path: 'slope.tif', sha256: '2'.repeat(64), sizeBytes: 20, mediaType: 'image/tiff' },
  grid: { width: 4, height: 4, crs, geotransform: [100, 1, 0, 100, 0, -1], pixelSizeMetre: 1 },
  units: { verticalUnitToMetre: 1, verticalDatum: null, slope: 'degree', aspect: null },
  domain: { edgePolicy: 'strict_3x3_nodata', nodata: -9999, validCells: 4, nodataCells: 12,
    minimumDegrees: 45, maximumDegrees: 45 },
  qc: { status: 'PASSED', readbackPassed: true, gridUnchanged: true, rangeChecked: true },
  execution: { state: 'completed' },
}

test('terrain receipt binds measured angles and rejects out-of-domain readback', () => {
  assert.doesNotThrow(() => valueSchemaSpecToJsonSchema(outputSchema))
  const result = parseReceipt(reply, request, identity, limits)
  assert.equal(result.receiptVersion, 'gis.receipt.v2')
  assert.equal(result.verifiedFacts.find(fact => fact.name === 'maximumDegrees').value, 45)
  assert.ok(result.verifiedFacts.every(fact => fact.readbackHash === reply.output.sha256))
  const empty = { ...reply, domain: { ...reply.domain, validCells: 0, nodataCells: 16, minimumDegrees: null, maximumDegrees: null } }
  assert.equal(parseReceipt(empty, request, identity, limits).verifiedFacts.length, 2)
  assert.deepEqual(governance, { workload: 'raster_heavy', cpuThreads: 1 })
  assert.equal(workflowContract.outputs[0].crsPolicy, 'same_as_input')
  for (const mutation of [
    { grid: { ...reply.grid, crs: 'EPSG:32633' } },
    { grid: { ...reply.grid, geotransform: [100, 1, 0, 100, 0, -1, 0] } },
    { domain: { ...reply.domain, nodataCells: 16 } },
    { domain: { ...reply.domain, maximumDegrees: 360 } },
  ]) assert.throws(() => parseReceipt({ ...reply, ...mutation }, request, identity, limits), /CONTRACT/)
})
