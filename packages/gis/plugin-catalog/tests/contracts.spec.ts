import { expect, it } from 'vitest'
import {
  auditedProducer, batchFailure, batchResultCode, batchStatus, gisCapability, gisRetryPolicyFor, watchdogCode,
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
