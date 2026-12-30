import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { stat, access } from 'node:fs/promises'
import { join } from 'node:path'
import { SnapshotCache } from '../src/snapshots.ts'
import { readDataset } from '../src/progressive.ts'
import { previewRunner } from '../src/runner.ts'
import { readPreview } from '../src/preview.ts'
import { recordedSource } from '../src/preview-source.ts'
import { decodeRender } from '../src/decode.ts'
const [root, python] = process.argv.slice(2)
assert(root && python)
const exec = promisify(execFile)
let snapshot = ''
const renderer = previewRunner()
const runner: typeof renderer = { async run(args, options) {
  snapshot = args[1]!
  const info = await stat(snapshot, { bigint: true })
  assert.equal(info.mode & 0o777n, args[0] === 'dataset' ? 0o400n : 0o600n)
  assert.notEqual(info.ino, (await stat(join(root, 'tiny.png'), { bigint: true })).ino)
  return renderer.run(args, options)
} }
const read = (path: string, signal = new AbortController().signal) => readPreview(runner, root, root, path, signal)
for (const [name, format] of [['tiny.png','PNG'],['tiny.jpg','JPEG'],['tiny.tif','GeoTIFF'],['tiny.gpkg','GPKG']]) {
  const result = await read(name!)
  assert(result.ok, JSON.stringify(result))
  assert.equal(result.value.format, format)
  assert.match(result.value.sha256, /^[a-f0-9]{64}$/)
  assert.match(result.value.image, /^data:image\/png;base64,/)
  assert.equal(result.value.source.callId, null)
  if (format === 'GPKG') {
    assert(result.value.map, 'GPKG includes bounded map data')
    assert.equal(result.value.map.layers.length, 1)
    assert.equal(result.value.map.layers[0]!.features.length, 2)
    assert.equal(result.value.map.layers[0]!.features[0]!.shapes[0]!.kind, 'point')
    assert.deepEqual(result.value.map.layers[0]!.features[0]!.properties, { label: 'sample' })
  }
  await assert.rejects(access(snapshot))
}
for (const [name, code] of [['bad.png','FORMAT'],['invalid.tif','NO_VALID_DATA'],['huge.tif','PIXEL_LIMIT'],['mixed.gpkg','MIXED_CRS'],['many.gpkg','FEATURE_LIMIT'],['busy.gpkg','BUSY_DATASET'],['link.png','SYMLINK'],['big.png','TOO_LARGE'],['../outside.png','OUTSIDE_WORKSPACE'],['https://example/a.png','PATH']]) {
  const result = await read(name!)
  assert(!result.ok, name)
  assert.equal(result.code, code, name)
}
for (const [name, range, mask, noData, pixels] of [
  ['float.tif', [-2.5, 7.5], 'all-valid', null, [0, 64, 128, 255]],
  ['int.tif', [-100, 300], 'all-valid', null, [0, 64, 128, 255]],
  ['nodata.tif', [10, 30], 'nodata', -999, [0, 0, 128, 255]],
  ['mask.tif', [10, 30], 'per-dataset', null, [0, 0, 128, 255]],
  ['nonfinite.tif', [10, 20], 'nodata', 'nan', [0, 0, 0, 255]],
  ['constant.tif', [5, 5], 'all-valid', null, [127, 127, 127, 127]],
] as const) {
  const result = await read(name)
  assert(result.ok, JSON.stringify(result))
  const value = result.value
  assert.deepEqual(value.range, range)
  assert.equal(value.maskType, mask)
  assert.equal(value.noData, noData)
  assert.equal(value.bandCount, 3)
  assert.equal(value.scienceStatus, 'EXPLORATORY_ONLY')
  assert.equal(value.display, 'first-band-nearest-sampled-finite-range-grayscale')
  const decoded = JSON.parse((await exec(python, ['-I', '-c',
    'from PIL import Image; import io,base64,json,sys; im=Image.open(io.BytesIO(base64.b64decode(sys.argv[1]))); print(json.dumps(list(im.getdata())))',
    value.image.split(',')[1]!,
  ])).stdout) as number[][]
  assert.deepEqual(decoded.map(p => p[0]), pixels)
  assert(decoded.every(p => p[0] === p[1] && p[1] === p[2]), 'must not use RGB bands')
  const alpha = name === 'nonfinite.tif' ? [0, 0, 255, 255] : ['nodata.tif', 'mask.tif'].includes(name) ? [0, 255, 255, 255] : [255, 255, 255, 255]
  assert.deepEqual(decoded.map(p => p[3]), alpha)
}
assert.throws(() => decodeRender(JSON.stringify({ format: 'GeoTIFF', image: 'data:image/png;base64,', layers: [] })))
const cancelled = new AbortController(); cancelled.abort()
assert.deepEqual(await read('tiny.png', cancelled.signal), { ok: false, code: 'CANCELLED' })
const broken = await readPreview({ async run(args) { snapshot = args[1]!; throw new Error('broken') } }, root, root, 'tiny.png', new AbortController().signal)
assert(!broken.ok)
await assert.rejects(access(snapshot))
const hash = 'a'.repeat(64)
const buffer = { success: true, tool: 'vector.buffer', plugin: 'gis-vector-geometry',
  schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1' }
const events = [{ seq: 1, type: 'tool/call', data: { callId: 'call1', name: 'vector.buffer' } }, { seq: 2, type: 'tool/result', data: { message: { isError: false, toolCallId: 'call1', content: [{ type: 'text', text: JSON.stringify({ ...buffer, sessionId: 'session', callId: 'call1', output: { path: '/output.gpkg', sha256: hash }, qc: { passed: true } }) }] } } }]
assert.equal(recordedSource(events, 'session', '/output.gpkg', hash).callId, 'call1')
const failedEvents = structuredClone(events); Object.assign(failedEvents[1]!.data.message!, { isError: true })
assert.equal(recordedSource(failedEvents, 'session', '/output.gpkg', hash).callId, null)
assert.equal(recordedSource(events, 'other', '/output.gpkg', hash).callId, null)
assert.equal(recordedSource(events, 'session', '/output.gpkg', 'b'.repeat(64)).callId, null)
assert.equal(recordedSource(events, 'session', '/different', hash).callId, null)
assert.throws(() => decodeRender(JSON.stringify({ format:'PNG',image:'data:image/png;base64,'+'a'.repeat(699075),layers:[] })))
assert.throws(() => decodeRender(JSON.stringify({ format:'PNG',image:'javascript:alert(1)',layers:[] })))
const detail = (path: string, request: Parameters<typeof readDataset>[4]) => readDataset(
  runner, root, root, path, request, new AbortController().signal)
const metadata = await detail('large.gpkg', { kind: 'metadata' })
assert(metadata.ok && metadata.value.kind === 'metadata', JSON.stringify(metadata))
assert(metadata.value.bytes > 16 * 1048576)
assert.equal(metadata.value.layers[0]?.featureCount, 2001)
const page = await detail('large.gpkg', { kind: 'vector', revision: metadata.value.revision, layer: 0, offset: 2000, window: null })
assert(page.ok && page.value.kind === 'vector', JSON.stringify(page))
assert.equal(page.value.rows.length, 1)
assert.equal(page.value.more, false)
assert.equal(page.value.rows[0]?.values[0], 'sample')
assert(page.value.features.length > 0 && page.value.features.length <= 144)
const region = await detail('large.gpkg', { kind: 'vector', revision: metadata.value.revision, layer: 0,
  offset: 0, window: { west: 0, south: 0, east: 0.03, north: 0.03 } })
assert(region.ok && region.value.kind === 'vector' && region.value.features.length > 0 && region.value.features.length <= 4)
assert.deepEqual(await detail('large.gpkg', { kind: 'vector', revision: 'a'.repeat(64), layer: 0, offset: 0, window: null }),
  { ok: false, code: 'CHANGED' })
assert.deepEqual(await detail('busy.gpkg', { kind: 'metadata' }), { ok: false, code: 'BUSY_DATASET' })
assert.deepEqual(await detail('../outside.gpkg', { kind: 'metadata' }), { ok: false, code: 'OUTSIDE_WORKSPACE' })
for (const [file, format] of [['tiny.geojson', 'GeoJSON'], ['tiny.fgb', 'FlatGeobuf']] as const) {
  const value = await detail(file, { kind: 'metadata' })
  assert(value.ok && value.value.kind === 'metadata' && value.value.format === format, JSON.stringify(value))
}
const tiff = await detail('float.tif', { kind: 'metadata' })
assert(tiff.ok && tiff.value.kind === 'metadata' && tiff.value.raster?.bands === 3)
const band = await detail('float.tif', { kind: 'raster', revision: tiff.value.revision, band: 2 })
assert(band.ok && band.value.kind === 'raster', JSON.stringify(band))
assert.deepEqual(band.value.range, [250, 250])
assert.deepEqual(band.value.bandStats[0], {
  band: 2, range: [250, 250], validPixels: 4, counts: [4, ...Array.from({ length: 31 }, () => 0)], noData: null,
})
console.log('preview checks passed: real PNG/JPEG/GTiff/GPKG, safety refusals, private snapshot cleanup, cancellation, source identity')

const projected = await detail('projected.gpkg', { kind: 'metadata' })
assert(projected.ok && projected.value.kind === 'metadata', JSON.stringify(projected))
assert.equal(projected.value.schemaVersion, 2)
assert.equal(projected.value.scienceStatus, 'UNKNOWN')
assert.equal(projected.value.layers[0]?.crs, 'EPSG:26918')
assert.equal(projected.value.layers[0]?.comparable, true)
assert.deepEqual(projected.value.layers[0]?.units, { kind: 'projected', linearUnit: 'metre', metersPerUnit: 1 })
const layer = { revision: projected.value.revision, layer: 0 }
assert.deepEqual(await detail('projected.gpkg', { ...layer, kind: 'vector-attributes', offset: 0, limit: 26 }),
  { ok: false, code: 'VIEW_REQUEST' })
const viewport = await detail('projected.gpkg', { ...layer, kind: 'vector-viewport',
  window: { west: -75.002, east: -74.998, south: 39.74, north: 39.76 }, targetCrs: 'EPSG:4326', requestId: 'map' })
const attributes = await detail('projected.gpkg', { ...layer, kind: 'vector-attributes', offset: 225, limit: 25, requestId: 'table' })
const exact = await detail('projected.gpkg', { ...layer, kind: 'vector-feature', fid: '250', targetCrs: 'EPSG:4326', requestId: 'exact' })
assert(viewport.ok && viewport.value.kind === 'vector-viewport', JSON.stringify(viewport))
assert.equal(viewport.value.crs, 'EPSG:4326')
assert.equal(viewport.value.requestId, 'map')
assert(viewport.value.renderedFeatures <= 144)
assert(!viewport.value.features.some(item => item.id === '250'))
assert(attributes.ok && attributes.value.kind === 'vector-attributes', JSON.stringify(attributes))
assert.equal(attributes.value.rows.length, 25)
assert.equal(attributes.value.totalRows, 250)
assert.equal(attributes.value.requestId, 'table')
assert(exact.ok && exact.value.kind === 'vector-feature', JSON.stringify(exact))
assert.equal(exact.value.feature?.id, '250')
assert.equal(exact.value.feature?.properties.index, 249)
assert(exact.value.bounds && Math.abs(exact.value.bounds.west + 75) < 0.01)
const unknown = await detail('unreferenced.gpkg', { kind: 'metadata' })
assert(unknown.ok && unknown.value.kind === 'metadata', JSON.stringify(unknown))
assert.equal(unknown.value.layers[0]?.crsKnown, false)
assert.deepEqual(await detail('unreferenced.gpkg', { ...layer, revision: unknown.value.revision,
  kind: 'vector-feature', fid: 1, targetCrs: 'EPSG:4326' }), { ok: false, code: 'UNKNOWN_CRS' })
assert.deepEqual(await detail('float.tif', { kind: 'raster', revision: tiff.value.revision, targetCrs: 'EPSG:4326' }),
  { ok: false, code: 'UNKNOWN_CRS' })
const rgb = await detail('rgb.tif', { kind: 'metadata' })
assert(rgb.ok && rgb.value.kind === 'metadata', JSON.stringify(rgb))
for (const mode of ['minmax', 'percentile', 'histogram'] as const) {
  const crop = await detail('rgb.tif', { kind: 'raster', revision: rgb.value.revision, bands: mode === 'minmax' ? [1] : [1, 2, 3],
    window: { west: 500000, south: 4399960, east: 500040, north: 4400000 }, stretch: { mode },
    noDataMask: mode === 'histogram' ? 'highlight' : 'transparent', requestId: mode })
  assert(crop.ok && crop.value.kind === 'raster', JSON.stringify(crop))
  assert.equal(crop.value.sampledWidth, 4)
  assert.equal(crop.value.histogram.length, crop.value.bands.length)
  assert.deepEqual(crop.value.bandStats.map(stats => [stats.band, stats.range, stats.validPixels]),
    crop.value.bands.map(band => [band, [band, 27 * band], 15]))
  assert.deepEqual(crop.value.bandStats.map(stats => stats.counts), crop.value.histogram)
  assert.equal(crop.value.requestId, mode)
  const pixel: unknown = JSON.parse((await exec(python, ['-I', '-c',
    'from PIL import Image; import io,base64,json,sys; im=Image.open(io.BytesIO(base64.b64decode(sys.argv[1]))); print(json.dumps(im.getpixel((0,0))))',
    crop.value.image.split(',')[1]!,
  ])).stdout)
  assert.deepEqual(pixel, mode === 'histogram' ? [255, 0, 255, 255] : [0, 0, 0, 0])
}

const grid = { width: 2, height: 2, validMask: 'gA==' }
const aligned = { kind: 'raster' as const, revision: rgb.value.revision, targetCrs: 'EPSG:26918',
  window: { west: 500000, east: 500080, south: 4399920, north: 4400000 }, targetGrid: grid }
const masked = await detail('rgb.tif', aligned)
assert(masked.ok && masked.value.kind === 'raster', JSON.stringify(masked))
assert.equal(masked.value.sampledWidth, 2)
assert.equal(masked.value.sampledHeight, 2)
assert.equal(masked.value.validMask, grid.validMask)
assert.equal(masked.value.coverage, 'valid')
assert.deepEqual(masked.value.bounds, aligned.window)
const invalidMask = { run: async () => JSON.stringify({ ...masked.value, validMask: '8A==' }) }
assert.deepEqual(await readDataset(invalidMask, root, root, 'rgb.tif', aligned, new AbortController().signal),
  { ok: false, code: 'READ_FAILED' })
assert.equal(masked.value.histogram[0]?.reduce((sum, count) => sum + count, 0), 1)
assert.equal(masked.value.bandStats[0]?.validPixels, 1)
const maskedRaster = masked.value
const invalidHistogram = { run: async () => JSON.stringify({
  ...maskedRaster, bandStats: maskedRaster.bandStats.map(stats => ({ ...stats, validPixels: 0 })),
}) }
assert.deepEqual(await readDataset(invalidHistogram, root, root, 'rgb.tif', aligned, new AbortController().signal),
  { ok: false, code: 'READ_FAILED' })
for (const [coverage, west] of [['no-overlap', 500100], ['all-nodata', 500000]] as const) {
  const empty = await detail('rgb.tif', { ...aligned, window: { west, east: west + 10, south: 4399990, north: 4400000 } })
  assert(empty.ok && empty.value.kind === 'raster', JSON.stringify(empty))
  assert.equal(empty.value.coverage, coverage)
  assert.equal(empty.value.validMask, 'AA==')
  assert.equal(empty.value.bandStats[0]?.range, null)
  assert.equal(empty.value.bandStats[0]?.validPixels, 0)
}
for (const targetGrid of [{ ...grid, validMask: 'AAAA' }, { ...grid, width: 641 }]) {
  assert.deepEqual(await detail('rgb.tif', { ...aligned, targetGrid }), { ok: false, code: 'VIEW_REQUEST' })
}

const cache = new SnapshotCache(projected.value.bytes + 1, 1000)
const inspect = (file: string) => readDataset(runner, root, root, file, { kind: 'metadata' }, new AbortController().signal, cache)
assert((await inspect('projected.gpkg')).ok)
const previous = snapshot
assert((await inspect('projected.gpkg')).ok)
assert.equal(snapshot, previous)
assert((await inspect('unreferenced.gpkg')).ok)
await assert.rejects(access(previous))
const currentHash = projected.value.sha256
for (const [receiptHash, expected] of [[currentHash, 'VERIFIED'], ['a'.repeat(64), 'UNKNOWN']] as const) {
  const history = structuredClone(events)
  history[1]!.data.message!.content[0]!.text = JSON.stringify({ ...buffer,
    sessionId: 'session', callId: 'call1', output: { path: join(root, 'projected.gpkg'), sha256: receiptHash }, qc: { passed: true } })
  const verified = await readDataset(runner, root, root, 'projected.gpkg', { kind: 'metadata' },
    new AbortController().signal, cache, (path, sha) => Promise.resolve(recordedSource(history, 'session', path, sha)))
  assert(verified.ok && verified.value.kind === 'metadata', JSON.stringify(verified))
  assert.equal(verified.value.scienceStatus, expected)
  assert.equal(verified.value.source.verified, expected === 'VERIFIED')
}
