import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractVerifiedFacts } from '../../agent-planning/src/verified-facts.ts'
import { emitReceiptV2, matchesReceiptV2, renderVerifiedFacts } from '../../plugin-catalog/src/facts.ts'
import { gisCapability } from '../../plugin-catalog/src/capabilities.ts'
import { nativeFacts } from '../../plugin-catalog/src/native-facts.ts'
import { matchesStagedReceipt } from '../../io-convert/src/runner.ts'
import { matchesPointCloudManifest } from '../../pointcloud-io/src/runner.ts'
import { parseReceipt as parsePointCloudReceipt } from '../../pointcloud-io/src/schema.ts'

const sha256 = 'a'.repeat(64)
const changedDigest = 'b'.repeat(64)
const file = (path, digest = sha256) => ({ path, sha256: digest, sizeBytes: 16, mediaType: 'application/json' })
const identity = tool => ({ tool, plugin: gisCapability(tool).id, sessionId: 'session', callId: 'call' })

for (const [tool, qc, artifacts, fields] of [
  ['hydro.terrainflow', { validCells: 4, potentiallyTruncatedCells: 2, edgeCells: 1, interiorCells: 1 },
    ['filled', 'conditioned', 'direction', 'accumulation', 'boundaryFlags'], {}],
  ['hydro.watershed', { basinCells: 4, boundaryTruncated: false, networkEdges: 3 },
    ['basinMask', 'geopackage', 'qc', 'provenance'], { area: { basinCells: 4 } }],
]) {
  test(`${tool} v2 binds facts to every readback artifact`, () => {
    const dispatch = identity(tool)
    const native = {
      ...dispatch, success: true, pluginVersion: gisCapability(tool).version,
      source: file('source'), output: file('out/manifest.json'), execution: { state: 'completed' },
      qc: { status: 'PASSED', readbackPassed: true, ...qc },
      artifacts: Object.fromEntries(artifacts.map(name => [name, file('out/' + name)])), ...fields,
    }
    const receipt = emitReceiptV2(native)
    assert.deepEqual(emitReceiptV2(structuredClone(native)), receipt)
    assert.ok(matchesReceiptV2(receipt))
    const collected = extractVerifiedFacts({ value: receipt }, { toolName: tool, ...dispatch })
    assert.ok(collected.verified)
    assert.equal(collected.artifacts.length, artifacts.length + 1)
    const tampered = structuredClone(receipt)
    tampered.artifacts[artifacts[0]].sha256 = changedDigest
    assert.equal(matchesReceiptV2(tampered), false)
    assert.throws(() => emitReceiptV2({ ...native, qc: { ...native.qc, readbackPassed: false } }), { code: 'CONTRACT' })
    const inconsistent = tool === 'hydro.terrainflow' ? { edgeCells: 0 } : { networkEdges: 4 }
    assert.throws(() => emitReceiptV2({ ...native, qc: { ...native.qc, ...inconsistent } }), { code: 'CONTRACT' })
  })
}

for (const [tool, fields] of [
  ['vector.reproject', { success: true, tool: 'vector.reproject', qc: { featureCount: 3, passed: true } }],
  ['raster.mask_reclass', { success: true, tool: 'raster.mask_reclass', qc: { valid: 4, readbackVerified: true } }],
  ['raster.classify_regions', { success: true, tool: 'raster.classify_regions', qc: { validPixels: 4, readbackPassed: true } }],
  ['raster.warp_to_grid', {
    success: true, tool: 'raster.warp_to_grid', qc: { coveredPixelCenters: 4 },
    output: { image: 'out/result' }, files: [file('out/result')],
  }],
  ['raster.sample_points', { success: true, tool: 'raster.sample_points', summary: { rows: 3 }, qc: { readbackPassed: true } }],
  ['terrain.surface_model', { success: true, tool: 'terrain.surface_model', result: { validCells: 3 }, qc: { readbackPassed: true } }],
  ['terrain.visibility', { success: true, tool: 'terrain.visibility', domain: { visibleCells: 3 }, qc: { readbackPassed: true } }],
  ['vector.geometry.repair', { success: true, tool: 'vector.geometry.repair', report: { repaired: 1 }, qc: { readbackPassed: true } }],
  ['vector.overlay.union', { success: true, tool: 'vector.overlay.union', qc: { readbackPassed: true } }],
  ['trajectory.prepare', {
    status: 'SUCCEEDED', scientific_status: 'UNVERIFIED', output_dir: 'out',
    manifest: 'out/manifest.json', summary: { points: 4, segments: 2 },
  }],
  ['raster.reference_mask.prepare', {
    status: 'SUCCEEDED', schema_id: 'gis-harness/reference-mask-result@1.0', recipe_id: 'gdal_reference_mask_v1',
    session_id: 'session', call_id: 'call', receiptRef: 'out/receipt.json', counts: { mapped: 3, unknown: 1 },
  }],
  ['raster.classification.agreement', {
    status: 'SUCCEEDED', schema_id: 'gis-harness/label-agreement-result@1.0', recipe_id: 'gdal_label_agreement_v1',
    session_id: 'session', call_id: 'call', receiptRef: 'out/receipt.json', overall: { paired: 4, matching: 3, agreement: 0.75 },
  }],
  ['raster.quality_mask', {
    status: 'SUCCEEDED', schema_id: 'gis-harness/quality-mask-result@1.0', recipe_id: 'gdal_declared_quality_v1',
    session_id: 'session', call_id: 'call', receiptRef: 'out/receipt.json', qualityCounts: { included: 2, excluded: 1, unknown: 1 },
  }],
]) {
  test(`${tool} native readback binds the workbench card to the artifact digest`, () => {
    const workbench = identity(tool)
    const native = { ...fields, output: { ...file('out/result'), count: 4, ...fields.output } }
    const verifiedFacts = nativeFacts(native, workbench)
    assert.ok(verifiedFacts?.length)
    const receipt = { ...native, workbench, verifiedFacts, receiptVersion: 'gis.receipt.v2',
      deliveryCard: renderVerifiedFacts(verifiedFacts) }
    assert.ok(matchesReceiptV2(receipt))
    assert.deepEqual(nativeFacts(structuredClone(native), workbench), verifiedFacts)
    const replaced = receipt.files
      ? { ...receipt, files: [{ ...receipt.files[0], sha256: changedDigest }] }
      : { ...receipt, output: { ...receipt.output, sha256: changedDigest } }
    assert.equal(matchesReceiptV2(replaced), false)
    assert.equal(matchesReceiptV2({ ...receipt, workbench: { ...workbench, plugin: 'gis-other' } }), false)
  })
}

test('conversion refuses a published receipt whose readback evidence differs from stdout', () => {
  const staged = { items: [{ outputFiles: [file('out/converted.gpkg')] }], cleanupWarnings: [] }
  const receipt = { ...staged, cleanupWarnings: ['Publication succeeded; parent durability requires verification'] }
  assert.ok(matchesStagedReceipt(receipt, structuredClone(staged)))
  const changed = structuredClone(staged)
  changed.items[0].outputFiles[0].sha256 = changedDigest
  assert.equal(matchesStagedReceipt(receipt, changed), false)
})

test('temporal query facts are bound to the input snapshot and selected-row readback', () => {
  const workbench = identity('temporal.query_features')
  const native = {
    status: 'ok', dataset_identity: { id: 'registered', sha256 }, matched_count: 2, returned: 1,
    features: [{ id: '1', time_utc: '2020-01-01T00:00:00Z', attributes: [] }],
    qc: { status: 'PASS', features_sha256: changedDigest },
  }
  const verifiedFacts = nativeFacts(native, workbench)
  assert.deepEqual(verifiedFacts?.map(fact => fact.value), [2, 1])
  const receipt = { ...native, workbench, verifiedFacts, receiptVersion: 'gis.receipt.v2',
    deliveryCard: renderVerifiedFacts(verifiedFacts) }
  assert.ok(matchesReceiptV2(receipt))
  assert.equal(matchesReceiptV2({ ...receipt, dataset_identity: { ...native.dataset_identity, sha256: changedDigest } }), false)
  assert.equal(matchesReceiptV2({ ...receipt, features: [] }), false)
})

test('point-cloud manifest matches the invocation file set and independent PDAL measurements', () => {
  const tool = 'pointcloud.io'
  const operation = 'convert'
  const metadata = { sha256, size_bytes: 16, format: 'las', point_count: 2, bounds: [0, 0, 1, 1], crs: 'EPSG:4326' }
  const outputs = [{ path: 'out/cloud.las', ...metadata }]
  const native = {
    success: true, tool, operation, input: { path: 'cloud.laz', ...metadata, format: 'laz' }, outputs,
    qc: { status: 'PASS', checks: ['pdal_readback'], warnings: [] },
    provenance: { session_id: 'session', call_id: 'call', backend: {}, parameters_hash: sha256 }, limitations: [],
  }
  const dispatch = { operation, sessionId: 'session', callId: 'call', request: { input: 'cloud.laz', output_dir: 'out' } }
  const receipt = parsePointCloudReceipt(native, dispatch)
  assert.ok(matchesPointCloudManifest(receipt, { tool, operation, outputs }))
  assert.equal(matchesPointCloudManifest(receipt, { tool, operation,
    outputs: [{ ...outputs[0], sha256: changedDigest }] }), false)
  assert.throws(() => parsePointCloudReceipt({ ...native, outputs: [...outputs, ...outputs] }, dispatch), /output set/)
  assert.throws(() => parsePointCloudReceipt({ ...native, outputs: [{ ...outputs[0], path: 'other/cloud.las' }] }, dispatch), /output set/)
})
