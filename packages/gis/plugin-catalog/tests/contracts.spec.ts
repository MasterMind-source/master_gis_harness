import { createHash } from 'node:crypto'
import { cartographyReceipt } from '@deepseek-ai/dsh-gis-map-styling'
import { expect, it } from 'vitest'
import {
  auditedProducer, batchFailure, batchResultCode, batchStatus, gisCapability, gisRetryPolicyFor,
  matchesReceiptV2, nativeFacts, verifiedCartographyLayout, visualQaFacts, watchdogCode,
} from '../src/contracts.ts'
import catalog from '../src/catalog.generated.ts'
import { cartographyFacts } from '../src/cartography-facts.ts'
import { producerReceipt, producerReceiptV1 } from '../../../preset/gis-workbench-policy/src/receipt.ts'

function readReceipt(identity: { tool: string; sessionId: string; callId: string }, value: object,
  readback?: Uint8Array, legacy = false) {
  const { tool, sessionId, callId } = identity
  const events = [
    { seq: 1, type: 'tool/call', data: { name: tool, callId } },
    { seq: 2, type: 'tool/result', data: { message: {
      toolCallId: callId, isError: false, content: [{ type: 'text', text: JSON.stringify(value) }],
    } } },
  ]
  const read = legacy ? producerReceiptV1 : producerReceipt
  return read(events, callId, sessionId, (code) => { throw new Error(code) }, readback)
}

it('reads an exploratory IDW card only for its matching completed invocation', async () => {
  const { artifactReceipt } = await import('../../stat-interpolation/src/v8.ts')
  const identity = { tool: 'spatial.interpolate', plugin: 'gis-stat-interpolation', callId: 'idw', sessionId: 's' }
  const output = { path: 'runs/idw/prediction.tif', sha256: 'a'.repeat(64), sizeBytes: 120, mediaType: 'image/tiff' }
  const receipt = {
    ...identity, status: 'exploratory', prediction: output.path, manifestSha256: 'b'.repeat(64),
    pluginVersion: '0.2.2-rc.1', validCells: 3, totalCells: 5,
    ...artifactReceipt(output, [
      ['validCells', 3, 'cells', 'Predicted cells reopened from GeoTIFF', 'validCells'],
      ['nodataCells', 2, 'cells', 'NoData cells reopened from GeoTIFF', 'totalCells-validCells'],
    ]),
  }
  expect(readReceipt(identity, receipt)).toEqual(receipt)
  expect(() => readReceipt(identity, receipt, undefined, true)).toThrow('PRODUCER')
  for (const change of [{ status: 'failed' }, { success: false }, { validCells: 2 }, { deliveryCard: '' },
    { plugin: 'other' }, { pluginVersion: 'other' }, { callId: 'other' }, { sessionId: 'other' },
    { execution: { state: 'completed', status: 'ok' } }, { output: { ...output, callId: 'other' } }]) {
    expect(() => readReceipt(identity, { ...receipt, ...change })).toThrow()
  }
})

it('binds static tools to one owner without granting discovery-only tools producer permissions', () => {
  for (const entry of catalog.entries) {
    for (const tool of entry.tools) expect(gisCapability(tool)?.id).toBe(entry.id)
  }
  expect(Object.isFrozen(auditedProducer('vector.buffer')?.permissions)).toBe(true)
  expect(auditedProducer('vector.buffer')).toMatchObject({ artifactKind: 'gpkg', receiptVersion: 1 })
  for (const tool of ['unknown', 'constructor', '__proto__', 'vector.buffer.extra', 'workspace.discover']) {
    expect(auditedProducer(tool)).toBeUndefined()
  }
})

it('checks style facts and the immutable snapshot against the audited producer and readback', () => {
  const sha256 = 'a'.repeat(64)
  const assetSnapshotDigest = 'b'.repeat(64)
  const receipt = {
    success: true, tool: 'map.styling.export', plugin: 'gis-map-styling', pluginVersion: '1.0.0',
    callId: 'call-1', sessionId: 'session-1', receiptVersion: 'gis.receipt.v2',
    output: { path: 'runs/style/style.sld', sha256, sizeBytes: 100, mediaType: 'application/xml' },
    execution: { state: 'completed', exitCode: 0 }, qc: { status: 'PASSED', readbackPassed: true },
    format: 'sld', layerCount: 1, renderers: ['Roads'], assetSnapshotDigest,
    verifiedFacts: [
      { name: 'layerCount', value: 1, unit: 'layers', definition: 'Named layers parsed from the exported SLD',
        formulaVersion: '1', sourceField: 'layerCount', readbackHash: sha256 },
      { name: 'assetSnapshotDigest', value: assetSnapshotDigest, unit: 'sha256', definition: 'Immutable snapshot used by the style worker',
        formulaVersion: '1', sourceField: 'assetSnapshotDigest', readbackHash: sha256 },
    ],
    deliveryCard: 'layerCount=1 layers (Named layers parsed from the exported SLD)\n'
      + `assetSnapshotDigest=${assetSnapshotDigest} sha256 (Immutable snapshot used by the style worker)`,
  }
  expect(matchesReceiptV2(receipt)).toBe(true)
  expect(matchesReceiptV2({ ...receipt, pluginVersion: '2.0.0' })).toBe(false)
  expect(matchesReceiptV2({ ...receipt, renderers: [] })).toBe(false)
  expect(matchesReceiptV2({ ...receipt, assetSnapshotDigest: sha256 })).toBe(false)
})

it('requires the checked recipe identity before reporting QGIS Processing output bytes', () => {
  const sha256 = 'a'.repeat(64)
  const tool = 'gis_ext_qgis_processing.run'
  const identity = { tool, plugin: 'gis-ext-qgis-processing', callId: 'call-qgis', sessionId: 'session-qgis' }
  const receipt = {
    ...identity, success: true, pluginVersion: '0.1.0', scientificValidation: 'UNVERIFIED',
    recipeId: 'terrain_mask', recipeSha256: sha256, assetSnapshotDigest: sha256, parametersHash: sha256,
    backend: { providerId: 'qgis-processing', schemaHash: sha256, identity: sha256 },
    qc: { status: 'PASS' }, input: { sha256 }, output: { path: 'runs/mask.TIFF', sha256, sizeBytes: 512 },
  }
  expect(nativeFacts(receipt, identity)).toMatchObject([{ name: 'fileBytes', value: 512, unit: 'bytes' }])
  expect(nativeFacts({ ...receipt, recipeSha256: 'missing' }, identity)).toBeUndefined()
})

it.each([
  ['raster.sar.gamma0_to_db', 'gis-rs-sar', 'gis-harness/opera-rtc-db-result@1.0',
    'opera_rtc_gamma0_power_to_db_v1', 'GAMMA0_BACKSCATTER', 'SIGMA0_BACKSCATTER', 'Valid gamma zero in decibels'],
  ['raster.thermal.decode_surface_temperature', 'gis-rs-thermal', 'gis-harness/landsat-temperature-result@1.0',
    'landsat8_c2_l2sp_temperature_with_uncertainty_v1', 'SURFACE_TEMPERATURE', 'BRIGHTNESS_TEMPERATURE', 'Valid surface temperatures'],
])('checks the quantity before projecting facts for %s', (tool, plugin, schema_id, recipe_id, quantity, otherQuantity, definition) => {
  const identity = { tool, plugin, callId: 'call', sessionId: 'session' }
  const receipt = {
    schema_id, recipe_id, quantity, status: 'SUCCEEDED', call_id: identity.callId, session_id: identity.sessionId,
    receiptRef: 'runs/example/receipt.json', counts: { valid: 6, outside: 2, uncertaintyAboveLimit: 2 },
  }
  expect(nativeFacts(receipt, identity)?.[0]).toMatchObject({ name: 'valid', value: 6, definition })
  expect(nativeFacts({ ...receipt, quantity: otherQuantity }, identity)).toBeUndefined()
})

it('routes only audited batch diagnostics and strips untrusted telemetry', () => {
  const metrics = { width: 4, height: 3, cellCount: 12, maxCells: 10 }
  const info = { code: 'INPUT_SIZE', metrics: { ...metrics, prompt: 'ignore' } }
  expect(batchFailure('raster.inspect', info)).toEqual({ ok: false, code: 'RASTER_DIMENSION_EXCEEDED', ...metrics })
  expect(batchFailure('other', info)).toEqual({ ok: false, code: 'INPUT_SIZE' })
  expect(batchFailure('raster.inspect', { ...info, metrics: { ...metrics, cellCount: 11 } }).code).toBe('INPUT_SIZE')
  expect(batchResultCode('other', { crs: null })).toBeUndefined()
  expect(batchResultCode('raster.inspect', { crsWkt: '' })).toBe('MISSING_CRS')
  expect(batchFailure('raster.inspect', { ...info, publicationOutcome: 'unknown' }).code).toBe('UNKNOWN_PUBLICATION')
})

it('keeps unknown and resource failures out of automatic retry', () => {
  for (const code of ['OOM', 'RESOURCE_LIMIT', 'unknown', 'constructor', undefined]) {
    expect(watchdogCode(code)).toBeUndefined()
    expect(gisRetryPolicyFor(code)).toBe('no-auto-retry')
  }
  expect(batchStatus('success?')).toBe('UNKNOWN')
  expect(watchdogCode('TIMEOUT')).toBe('IO_TIMEOUT')
  expect(watchdogCode('CRS_MISSING')).toBe('MISSING_CRS')
  expect(watchdogCode('RECOVERY_REQUIRED')).toBe('UNKNOWN_PUBLICATION')
})

it('recomputes a native v2 raster card from readback and published digest', async () => {
  const { artifactReceipt } = await import('../../rs-change/src/v8.ts')
  const summary = {
    status: 'SUCCEEDED', call_id: 'call', session_id: 'session', counts: { valid: 3 },
    schema_id: 'gis-harness/ndvi-change-result@1.0', recipe_id: 'gdal_ndvi_delta_v1',
    minimum: -0.5, maximum: 0.2, deltaRaster: 'runs/change/delta.tif',
  }
  const receipt = { ...summary, ...artifactReceipt(summary, summary.deltaRaster, Buffer.from('raster'), [
    ['validPixels', 3, 'pixels', 'Finite NDVI differences', 'counts.valid'],
    ['minimumDelta', -0.5, '1', 'Smallest stored NDVI difference', 'minimum'],
    ['maximumDelta', 0.2, '1', 'Largest stored NDVI difference', 'maximum'],
  ]) }
  expect(matchesReceiptV2(receipt)).toBe(true)
  for (const change of [{ counts: { valid: 4 } }, { minimum: -0.6 }, { call_id: 'previous-call' },
    { pluginVersion: 'old' }, { output: { ...receipt.output, sha256: 'c'.repeat(64) } }]) {
    expect(matchesReceiptV2({ ...receipt, ...change })).toBe(false)
  }
})

it('binds typed ZIP members and CRS to the independently read manifest', async () => {
  const { bundle, typedMember } = await import('../../delivery-export/src/bundle.ts')
  const { emitReceiptV2 } = await import('../src/contracts.ts')
  const inputs = [
    { path: 'runs/roads.gpkg', sha256: 'a'.repeat(64), sizeBytes: 100 },
    { path: 'runs/parks.gpkg', sha256: 'b'.repeat(64), sizeBytes: 200 },
  ]
  const plan = bundle(inputs.map((file, index) => {
    const mediaType = 'application/geopackage+sqlite3'
    const member = typedMember('gpkg', index, 'EPSG:4326', mediaType)
    if (!member) throw new Error('Expected GeoPackage member')
    return { ...file, ...member, size: file.sizeBytes, mediaType, source: {
      sessionId: 'session', callId: String(index), tool: 'vector.buffer', version: '0.1.0', schema: 1,
      producerQc: { status: 'PASSED', readbackPassed: true },
    } }
  }), 'typed')
  const receipt = emitReceiptV2({
    success: true, plugin: 'gis-delivery-export', pluginVersion: '0.2.0', tool: 'gis.delivery.export',
    sessionId: 'session', callId: 'archive', execution: { state: 'completed' }, composite: 'archive',
    qc: { status: 'PASSED', readbackPassed: true }, inputs,
    readback: { sourceBytes: 300, archiveBytes: 1000 },
    output: { path: 'bundle.zip', mediaType: 'application/zip', sizeBytes: 1000, sha256: 'c'.repeat(64) },
    version: plan.version, manifestSha256: plan.manifestEntry.sha256, members: plan.artifacts,
    manifest: { ...plan.manifestEntry, role: 'manifest', mediaType: 'application/json' },
  })
  expect(matchesReceiptV2(receipt)).toBe(true)
  expect(matchesReceiptV2({ ...receipt, members: receipt.members.map((member, index) =>
    index === 0 ? { ...member, crs: 'EPSG:32654' } : member) })).toBe(false)
})

it('recomputes Host lifecycle facts without granting a tool route', async () => {
  const { receipt } = await import('../../agent-plugin-creation/src/integrity.ts')
  const { gisResourceBudget, gisServiceWorkflowContract } = await import('../src/contracts.ts')
  const value = receipt('trial', { pluginDigest: 'a'.repeat(64), trialDigest: 'b'.repeat(64) }, false)
  expect(matchesReceiptV2(value)).toBe(true)
  expect(matchesReceiptV2({ ...value, success: true })).toBe(false)
  expect(gisCapability('gis-agent-plugin-creation')).toBeUndefined()
  expect(gisServiceWorkflowContract('gis-agent-plugin-creation')?.toolName).toBe('gis-agent-plugin-creation')
  expect(gisResourceBudget('three_d.analyze')).toMatchObject({ cpuThreads: 1, allowGpu: false, training: false })
  expect(gisResourceBudget('raster.spectral_index')).toMatchObject({ workload: 'raster_heavy', cpuThreads: 1 })
  expect(gisResourceBudget('__proto__')).toBeUndefined()
})

it('uses the bound network manifest to verify counts absent from the summary', async () => {
  const { createHash } = await import('node:crypto')
  const { artifactReceipt } = await import('../../network-build/src/v8.ts')
  const { nativeReceiptReadbackFile, verifiedNativeReceipt } = await import('../src/contracts.ts')
  const output = { path: 'runs/network/graph.gpkg', sha256: 'a'.repeat(64), sizeBytes: 123, mediaType: 'application/geopackage+sqlite3' }
  const counts = { nodes: 3, arcs: 2, weak_components: 1, strong_components: 3 }
  const manifest = Buffer.from(JSON.stringify({ graph_id: 'graph', counts,
    files: { graph: { path: 'graph.gpkg', sha256: output.sha256, bytes: output.sizeBytes } },
  }))
  const manifest_path = 'runs/network/manifest.json'
  const sha256 = createHash('sha256').update(manifest).digest('hex')
  const identity = { tool: 'network.build', plugin: 'gis-network-build', sessionId: 'session', callId: 'call' }
  const receipt = {
    ...identity, pluginVersion: '0.1.0', status: 'SUCCEEDED', manifest_path,
    artifacts: [{ path: manifest_path, sha256, bytes: manifest.byteLength }],
    graph: { graph_id: 'graph', manifest_sha256: sha256 }, qc: { structural: 'PASS', ...counts },
    ...artifactReceipt(output, [
      ['nodes', 3, 'nodes', 'Graph nodes reopened from GeoPackage', 'counts.nodes'],
      ['arcs', 2, 'arcs', 'Directed arcs reopened from GeoPackage', 'counts.arcs'],
      ['weakComponents', 1, 'components', 'Weakly connected components', 'qc.weak_components'],
      ['strongComponents', 3, 'components', 'Strongly connected components', 'qc.strong_components'],
    ]),
  }
  expect(nativeReceiptReadbackFile(receipt, identity)).toEqual({ path: manifest_path, maxBytes: manifest.byteLength })
  expect(matchesReceiptV2(receipt)).toBe(false)
  expect(matchesReceiptV2(receipt, manifest)).toBe(true)
  expect(() => readReceipt(identity, receipt)).toThrow('PRODUCER')
  expect(readReceipt(identity, receipt, manifest)).toEqual(receipt)
  expect(verifiedNativeReceipt(receipt, identity, manifest)?.artifacts.map(file => file.path)).toEqual([output.path, manifest_path])
  expect(matchesReceiptV2(receipt, Buffer.from(manifest.toString().replace('"nodes":3', '"nodes":4')))).toBe(false)
})

it('binds a mesh summary to the Host call recorded in its companion receipt', async () => {
  const { receiptEvidence } = await import('../../3d-modeling/src/v8.ts')
  const { nativeReceiptReadbackFile, verifiedNativeReceipt } = await import('../src/contracts.ts')
  const identity = { tool: 'mesh.clean_triangles', plugin: 'gis-3d-modeling', sessionId: 'session', callId: 'mesh' }
  const meshRef = 'runs/cleaned/mesh.obj'
  const evidence = receiptEvidence(meshRef, Buffer.from('mesh'), [
    ['vertices', 3, 'vertices', 'Retained vertices', 'statistics.outputVertices'],
    ['triangles', 1, 'triangles', 'Retained triangles', 'statistics.outputFaces'],
    ['boundaryEdges', 3, 'edges', 'Open edges after cleanup', 'statistics.afterEdges.boundaryEdges'],
  ])
  const summary = {
    schema_id: 'gis-harness/obj-triangle-cleanup@1.0',
    meshRef, receiptRef: 'runs/cleaned/receipt.json', evidence,
    statistics: { outputVertices: 3, outputFaces: 1, afterEdges: { boundaryEdges: 3 } },
  }
  const receipt = Buffer.from(JSON.stringify({
    ...identity, ...evidence, pluginVersion: '0.1.0', schema_id: 'gis-harness/obj-triangle-cleanup-receipt@1.0',
    execution: { state: 'completed', exitCode: 0 },
  }))
  expect(matchesReceiptV2(summary)).toBe(true)
  expect(() => readReceipt(identity, summary)).toThrow('PRODUCER')
  expect(readReceipt(identity, summary, receipt)).toMatchObject({ tool: identity.tool, evidence })
  expect(() => readReceipt({ ...identity, callId: 'other' }, summary, receipt)).toThrow('PRODUCER')
  expect(nativeReceiptReadbackFile(summary, identity)?.path).toBe(summary.receiptRef)
  expect(verifiedNativeReceipt(summary, identity)).toBeUndefined()
  expect(verifiedNativeReceipt(summary, identity, receipt)?.verifiedFacts).toEqual(evidence.verifiedFacts)
  expect(verifiedNativeReceipt(summary, { ...identity, sessionId: 'wrong' }, receipt)).toBeUndefined()
})

it('continues to validate an existing workbench card over a nested producer card', async () => {
  const { renderVerifiedFacts } = await import('../src/contracts.ts')
  const workbench = { tool: 'three_d.convert', plugin: 'gis-3d-conversion', sessionId: 'session', callId: 'call' }
  const output = {
    ok: true, call_id: 'call', session_id: 'session', model_revision: 'a'.repeat(64),
    qc: { geometry_readback: 'PASS', schema: 'PASS' }, counts: { vertices: 3, triangles: 1 },
    evidence: { receiptVersion: 'gis.receipt.v2' },
  }
  const facts = nativeFacts(output, workbench, true)
  if (!facts) throw new Error('Expected historical workbench facts')
  expect(facts).toHaveLength(2)
  expect(nativeFacts(output, workbench)).toBeUndefined()
  expect(matchesReceiptV2({ ...output, workbench, verifiedFacts: facts, deliveryCard: renderVerifiedFacts(facts),
    receiptVersion: 'gis.receipt.v2' })).toBe(true)
})

const component = { required: false, present: false, valid: false, clipped: false }
const metrics = {
  blankRatio: 0.5, edgeClipRatio: 0, clippedEdges: [], contrastRatio: 5, labelOverlapRate: 0,
  placedLabelCount: 0, unplacedLabelCount: 0, labelRetentionRatio: 1, legend: component, scaleBar: component,
  mapExtents: [[0, 0, 10, 10]], mapExtentClipped: false,
}

function atlasCartography(mode: 'smart' | 'even' | 'all', total: number, maxPages: number, indices: number[]) {
  const sha256 = 'b'.repeat(64)
  const layout = { file: 'layout.png', bytes: 8, sha256 }
  const pages = indices.map(pageIndex => ({
    pageIndex, featureId: String(pageIndex), pageNumber: pageIndex + 1, metrics,
    artifact: { file: pageIndex === 0 ? 'atlas-preview.png' : `atlas-qa-${String(pageIndex + 1).padStart(3, '0')}.png`,
      bytes: 8, sha256: 'a'.repeat(64) },
  }))
  const atlas = { mode, maxPages, totalPageCount: total, pages, passed: true,
    maxRounds: 1, selectedRound: 1, stopReason: 'passed',
    rounds: [{ totalPageCount: total, pngSha256: 'a'.repeat(64),
      pages: Array.from({ length: total }, (_, pageIndex) => ({ pageIndex, featureId: String(pageIndex), metrics })) }],
    coverage: { inspectedPageCount: indices.length, ratio: indices.length / total, complete: indices.length === total } }
  return {
    tool: 'map.produce_cartography', plugin: 'gis-map-production', pluginVersion: '1.0.0',
    sessionId: 's', callId: 'c', success: true, receiptVersion: 'gis.receipt.v2',
    execution: { state: 'completed', exitCode: 0 }, qc: { status: 'PASSED', readbackPassed: true },
    output: { path: 'runs/map/production.json', sha256, sizeBytes: 700, mediaType: 'application/json' },
    manifest: {
      schemaVersion: 1, assetSnapshotDigest: sha256, layerCount: 1, selectedFeatureCount: 0, frameCount: 1, placedLabelCount: 0,
      labeledLayerCount: 0, styledLayerCount: 0, files: [layout, ...pages.map(page => page.artifact)],
      pages: Array.from({ length: total }, (_, i) => ({
        pageIndex: i + 1, featureId: String(i), files: [{ file: 'page.pdf', format: 'pdf', bytes: 8, sha256 }],
      })),
      visualQa: { maxRounds: 1, selectedRound: 1, selectedArtifact: layout, stopReason: 'passed',
        rounds: [{ round: 1, adjustments: {}, metrics, pngSha256: sha256 }], atlas },
    },
  }
}

it('projects exact Atlas coverage and binds the page evidence independently of layout QA', () => {
  const raw = atlasCartography('smart', 8, 3, [0, 3, 7])
  const evidence = cartographyFacts(raw, raw.tool)
  expect(evidence?.verifiedFacts).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'visualQa.passed', value: true }),
    expect.objectContaining({ name: 'visualQa.atlas.mode', value: 'smart' }),
    expect.objectContaining({ name: 'visualQa.atlas.totalPageCount', value: 8 }),
    expect.objectContaining({ name: 'visualQa.atlas.pageIndices', value: '0,3,7' }),
    expect.objectContaining({ name: 'visualQa.atlas.pageNumbers', value: '1,4,8' }),
    expect.objectContaining({ name: 'visualQa.atlas.coverage.ratio', value: 3 / 8 }),
    expect.objectContaining({ name: 'visualQa.atlas.coverage.complete', value: false }),
  ]))
  expect(matchesReceiptV2({ ...raw, ...evidence })).toBe(true)
  const even = atlasCartography('even', 8, 4, [0, 2, 4, 7])
  expect(cartographyFacts(even, even.tool)).toBeDefined()
  for (const invalid of [
    atlasCartography('smart', 8, 3, [0, 1, 7]),
    atlasCartography('even', 8, 4, [0, 2, 5, 7]),
    atlasCartography('smart', 8, 3, [0, 0, 7]),
    { ...raw, manifest: { ...raw.manifest, files: raw.manifest.files.slice(0, -1) } },
    { ...raw, manifest: { ...raw.manifest, files: raw.manifest.files.slice(1) } },
  ]) expect(cartographyFacts(invalid, invalid.tool)).toBeUndefined()
})

it('accepts all-page Atlas evidence only for complete coverage within both hard limits', () => {
  const raw = atlasCartography('all', 24, 1, Array.from({ length: 24 }, (_, i) => i))
  const bytes = raw.manifest.visualQa.atlas.pages.reduce((sum, page) => sum + page.artifact.bytes, 0)
  raw.output.sizeBytes = 128 * 1024 - bytes
  expect(cartographyFacts(raw, raw.tool)?.verifiedFacts).toContainEqual(
    expect.objectContaining({ name: 'visualQa.atlas.coverage.ratio', value: 1 }),
  )
  for (const invalid of [
    { ...raw, output: { ...raw.output, sizeBytes: raw.output.sizeBytes + 1 } },
    atlasCartography('all', 25, 3, Array.from({ length: 25 }, (_, i) => i)),
    atlasCartography('all', 5, 3, [0, 2, 4]),
  ]) expect(cartographyFacts(invalid, invalid.tool)).toBeUndefined()
})

const invocation = { sessionId: 's', callId: 'c', tool: 'map.produce_cartography', plugin: 'gis-map-production' }
const request = { sessionId: 's', callId: 'c', mode: 'single-v1', path: 'runs/map/layout.png' }

function production(winner?: 'baseline' | 'candidate') {
  const preview = { file: 'layout.png', bytes: 80, sha256: 'a'.repeat(64) }
  const template = { file: 'layout.qpt', bytes: 93, sha256: 'b'.repeat(64) }
  const candidate = { ...preview, bytes: 97, sha256: 'c'.repeat(64) }
  const baselineEvidence = { preview, metrics, files: [preview, template] }
  const candidateEvidence = { preview: candidate, metrics, files: [candidate, template] }
  const files = winner === 'candidate' ? candidateEvidence.files : baselineEvidence.files
  const visualQa = { maxRounds: 1, selectedRound: 1, selectedArtifact: preview, stopReason: 'passed' as const,
    rounds: [{ round: 1, adjustments: {}, metrics, pngSha256: preview.sha256 }] }
  const manifest = {
    schemaVersion: 1, assetSnapshotDigest: 'd'.repeat(64), layerCount: 1, selectedFeatureCount: 0, selections: [],
    frameCount: 1, placedLabelCount: 0, labeledLayerCount: 0, styledLayerCount: 0, files, pages: [], visualQa,
    ...(winner && { selectedBundle: winner, baselineEvidence, requiredFiles: files.map(row => row.file), atlasFormats: [] }),
    ...(winner === 'candidate' && { candidateEvidence, semanticCritiqueSha256: 'e'.repeat(64) }),
  }
  const json = JSON.stringify(manifest)
  const bytes = Buffer.from(winner ? json : json.replace('"contrastRatio":5', '"contrastRatio":5.0') + '\n')
  const receipt = (data: Buffer) => ({ manifest, ...cartographyReceipt(invocation, {
    path: 'runs/map/production.json', mediaType: 'application/json', sizeBytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  }, [
    ['layerCount', 1, 'layers', 'Frozen layers in the production manifest'],
    ['selectedFeatureCount', 0, 'features', 'Selection feature IDs verified against their frozen layers'],
    ['layoutFrameCount', 1, 'frames', 'Read-back QPT map frames'],
    ['layoutPlacedLabelCount', 0, 'labels', 'Checked label placements on the print layout'],
    ['atlasPageCount', 0, 'pages', 'Coverage pages verified against the plan'],
    ['fileCount', files.length, 'files', 'Checked cartography files in the production manifest'],
    ...visualQaFacts(visualQa),
  ]) })
  return { bytes, receipt, expected: winner === 'candidate' ? candidate : preview }
}

it('reserves the immutable layout grant for cartography without granting JSON delivery', () => {
  const producer = auditedProducer(invocation.tool)
  expect(producer).toMatchObject({ artifactKind: 'json', receiptVersion: 2, permissions: [],
    layoutDelivery: { mode: 'single-v1', file: 'layout.png' } })
  expect(Object.isFrozen(producer?.layoutDelivery)).toBe(true)
  const tools = catalog.entries.flatMap<string>(row => row.tools)
  expect(tools.filter(tool => gisCapability(tool)?.layoutDelivery)).toEqual([invocation.tool])
})

it.each([undefined, 'baseline', 'candidate'] as const)('binds the published layout and manifest bytes for %s', (winner) => {
  const { bytes, receipt, expected } = production(winner)
  const value = receipt(bytes)
  const record = readReceipt(invocation, value)
  expect(record).toEqual(value)
  expect(readReceipt(invocation, value, bytes)).toEqual(value)
  expect(verifiedCartographyLayout(record, request, bytes)).toEqual({
    path: request.path, sizeBytes: expected.bytes, sha256: expected.sha256, mediaType: 'image/png',
  })
  const changed = Buffer.from(bytes)
  changed[0] = 32
  for (const bad of [changed, bytes.subarray(1), Buffer.alloc(0)]) {
    expect(verifiedCartographyLayout(record, request, bad)).toBeUndefined()
    expect(() => readReceipt(invocation, value, bad)).toThrow('PRODUCER')
  }
  if (winner) {
    const padded = Buffer.concat([bytes, Buffer.from('\n')])
    expect(matchesReceiptV2(receipt(padded), padded)).toBe(false)
    expect(matchesReceiptV2({ ...value, manifest: { ...value.manifest, selectedBundle: undefined } }, bytes)).toBe(false)
  } else {
    expect(matchesReceiptV2(value, Buffer.from(JSON.stringify(value.manifest)))).toBe(false)
  }
})

it('refuses ambiguous or substituted raw manifests even with matching outer hashes and card counts', () => {
  const { bytes, receipt } = production()
  for (const raw of ['{', bytes.toString().replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'),
    bytes.toString().replace('layout.qpt', 'layout.qml'), bytes.toString().replace('"selections":[]', '"selections":[{}]')]) {
    const bad = Buffer.from(raw)
    expect(verifiedCartographyLayout(receipt(bad), request, bad)).toBeUndefined()
  }
})

it.each(['layout.png', 'LAYOUT.PNG', '../layout.png'])('refuses an extra %s even with an intact QPT', (file) => {
  const { bytes, receipt, expected } = production()
  const { manifest } = receipt(bytes)
  manifest.files.push({ ...expected, file })
  const bad = Buffer.from(JSON.stringify(manifest))
  expect(verifiedCartographyLayout(receipt(bad), request, bad)).toBeUndefined()
})

it('requires a print template beside the preview', () => {
  const { bytes, receipt } = production()
  const { manifest } = receipt(bytes)
  manifest.files.splice(1)
  const bad = Buffer.from(JSON.stringify(manifest))
  expect(verifiedCartographyLayout(receipt(bad), request, bad)).toBeUndefined()
})

it('rejects other modes, identities, directories, members and untrusted cards', () => {
  const { bytes, receipt } = production()
  const value = receipt(bytes)
  for (const patch of [{ mode: 'bundle-mixed-v1' }, { mode: 'png-multi-v1' }, { mode: 'bundle-typed-v2' },
    { sessionId: 'other' }, { callId: 'other' }, { path: 'runs/other/layout.png' }, { path: 'runs/map/layout.qpt' },
    { path: value.output.path }, { path: 'runs/map/../map/layout.png' }]) {
    expect(verifiedCartographyLayout(value, { ...request, ...patch }, bytes)).toBeUndefined()
  }
  for (const patch of [{ tool: 'map.atlas.export' }, { plugin: 'foreign' }, { pluginVersion: '2' }, { workbench: invocation },
    { receiptVersion: 1 }, { verifiedFacts: [] }, { deliveryCard: '' }, { output: { ...value.output, sizeBytes: 1 } },
    { output: { ...value.output, path: 'runs/../production.json' } }]) {
    expect(verifiedCartographyLayout({ ...value, ...patch }, request, bytes)).toBeUndefined()
  }
})
