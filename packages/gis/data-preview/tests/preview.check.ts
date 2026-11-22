import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { stat, access } from 'node:fs/promises'
import { join } from 'node:path'
import { readPreview } from '../src/preview.ts'
import { recordedSource } from '../src/preview-source.ts'
import { decodeRender } from '../src/decode.ts'
const [root, python] = process.argv.slice(2)
assert(root && python)
const exec = promisify(execFile)
let snapshot = ''
const runner = { async run(args: string[], { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }) {
  snapshot = args[3]!
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600)
  assert.notEqual((await stat(snapshot)).ino, (await stat(join(root, 'tiny.png'))).ino)
  return (await exec(python, args, { signal, timeout: timeoutMs, maxBuffer: 1048576 })).stdout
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
const broken = await readPreview({ async run(args) { snapshot = args[3]!; throw new Error('broken') } }, root, root, 'tiny.png', new AbortController().signal)
assert(!broken.ok)
await assert.rejects(access(snapshot))
const hash = 'a'.repeat(64)
const events = [{ type: 'tool/call', data: { callId: 'call1', name: 'vector.buffer' } }, { type: 'tool/result', data: { message: { toolCallId: 'call1', content: [{ type: 'text', text: JSON.stringify({ success: true, tool: 'vector.buffer', sessionId: 'session', callId: 'call1', output: { path: '/output.gpkg', sha256: hash }, qc: { passed: true } }) }] } } }]
assert.equal(recordedSource(events, 'session', '/output.gpkg', hash).callId, 'call1')
const failedEvents = structuredClone(events); Object.assign(failedEvents[1]!.data.message!, { isError: true })
assert.equal(recordedSource(failedEvents, 'session', '/output.gpkg', hash).callId, null)
assert.equal(recordedSource(events, 'other', '/output.gpkg', hash).callId, null)
assert.equal(recordedSource(events, 'session', '/output.gpkg', 'b'.repeat(64)).callId, null)
assert.equal(recordedSource(events, 'session', '/different', hash).callId, null)
assert.throws(() => decodeRender(JSON.stringify({ format:'PNG',image:'data:image/png;base64,'+'a'.repeat(699075),layers:[] })))
assert.throws(() => decodeRender(JSON.stringify({ format:'PNG',image:'javascript:alert(1)',layers:[] })))
console.log('preview checks passed: real PNG/JPEG/GTiff/GPKG, safety refusals, private snapshot cleanup, cancellation, source identity')
