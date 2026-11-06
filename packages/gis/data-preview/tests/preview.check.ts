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
  await assert.rejects(access(snapshot))
}
for (const [name, code] of [['bad.png','FORMAT'],['float.tif','RASTER_TYPE'],['mixedbands.tif','RASTER_TYPE'],['huge.tif','PIXEL_LIMIT'],['mixed.gpkg','MIXED_CRS'],['many.gpkg','FEATURE_LIMIT'],['busy.gpkg','BUSY_DATASET'],['link.png','SYMLINK'],['big.png','TOO_LARGE'],['../outside.png','OUTSIDE_WORKSPACE'],['https://example/a.png','PATH']]) {
  const result = await read(name!)
  assert(!result.ok, name)
  assert.equal(result.code, code, name)
}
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
