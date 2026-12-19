import { expect, it } from 'vitest'
import {
  auditedProducer, batchFailure, batchResultCode, batchStatus, gisCapability, gisRetryPolicyFor,
  matchesReceiptV2, nativeFacts, watchdogCode,
} from '../src/contracts.ts'
import catalog from '../src/catalog.generated.ts'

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
])('checks the physical quantity before projecting facts for %s', (tool, plugin, schema_id, recipe_id, quantity, otherQuantity, definition) => {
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
