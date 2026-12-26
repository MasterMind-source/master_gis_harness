/** Deterministic Xpra wire fixtures for mock sockets and a loopback WebSocket. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { decodeXpraPng, encodePacket, firstXpraFrame, parseModeAFrame, XpraPackets } from './mode-a-protocol.mjs'
import { ModeAFrameRelay } from '../../packages/gis/qgis-studio/src/mode-a-frame-relay.ts'

const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const rgba = Buffer.from([0x23, 0x45, 0x67, 0xff])
const sha256 = createHash('sha256').update(rgba).digest('hex')
const dimensions = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])

function chunk(name, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const content = Buffer.concat([Buffer.from(name), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(content))
  return Buffer.concat([length, content, crc])
}

function png(data) {
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', dimensions), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0)),
  ])
}

const image = png(deflateSync(Buffer.concat([Buffer.from([0]), rgba])))

function wire(payload, { index = 0, flags = index ? 0 : 0x10, compression = 0 } = {}) {
  const header = Buffer.from([0x50, flags, compression, index, 0, 0, 0, 0])
  header.writeUInt32BE(payload.length, 4)
  return Buffer.concat([header, payload])
}

const hello = wire(Buffer.concat([
  Buffer.from([194, 133]), Buffer.from('hello'), Buffer.from([103, 135]),
  Buffer.from('version'), Buffer.from([133]), Buffer.from('6.3.1'),
]))
const window = encodePacket(['new-window', 1, 0, 0, 1, 1])
const draw = encodePacket(['draw', 1, 0, 0, 1, 1, 'png', '', 1, 0, {}])

class MockSocket extends EventTarget {
  protocol = 'binary'
  send() { assert.fail('Viewer must never write to the WebSocket') }
  receive(data) {
    this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.from(data).buffer }))
  }
}

test('reads split and coalesced Xpra packets and joins the indexed PNG field to the draw', () => {
  const packets = new XpraPackets()
  const bytes = Buffer.concat([hello, window, wire(image, { index: 7 }), draw])
  assert.deepEqual([...packets.push(bytes.subarray(0, 3))], [])
  assert.deepEqual([...packets.push(bytes.subarray(3, 11))], [])
  const [greeting, announced, rendered] = [...packets.push(bytes.subarray(11))]
  assert.equal(greeting[0], 'hello')
  assert.equal(greeting[1].version, '6.3.1')
  assert.deepEqual(announced, ['new-window', 1, 0, 0, 1, 1])
  assert.deepEqual(rendered[7], image)
})

test('reads inline rencodeplus byte strings after packet decompression', () => {
  const payload = Buffer.concat([Buffer.from(';4:draw' + image.length + '/'), image, Buffer.from([127])])
  const packets = new XpraPackets()
  const [packet] = [...packets.push(wire(deflateSync(payload), { compression: 1 }))]
  assert.deepEqual(packet, ['draw', image])
})

test('rejects malformed packet sizes, encodings, attachment indices and rencodeplus payloads', () => {
  const oversized = Buffer.from(hello)
  oversized.writeUInt32BE(0xffffffff, 4)
  for (const [packet, message] of [
    [oversized, /Invalid Xpra packet header/u],
    [wire(Buffer.from('1:x'), { flags: 0 }), /Unexpected Xpra packet encoding/u],
    [wire(Buffer.from('1:x'), { compression: 16 }), /Unexpected Xpra packet compression/u],
    [Buffer.concat([wire(image, { index: 7 }), wire(image, { index: 7 })]), /Invalid Xpra binary field/u],
    [Buffer.concat([wire(image, { index: 2 }), hello]), /no matching packet entry/u],
    [wire(Buffer.from(';4:he')), /Truncated rencodeplus value/u],
    [wire(Buffer.from(';1:x\x7f\x7f')), /Trailing rencodeplus data/u],
  ]) {
    assert.throws(() => [...new XpraPackets().push(packet)], message)
  }
})

function viewerMessage(seq, pngBytes) {
  const header = Buffer.alloc(56)
  header.write('QGF1')
  header.writeUInt32BE(seq, 4)
  header.writeUInt32BE(1, 8)
  header.writeUInt32BE(1, 12)
  header.writeBigUInt64BE(123456n, 16)
  createHash('sha256').update(pngBytes).digest().copy(header, 24)
  return Buffer.concat([header, pngBytes])
}

test('reads the one-way frame without negotiating Xpra and verifies its pixels', async () => {
  const socket = new MockSocket()
  const frame = firstXpraFrame(socket, {
    decodeFrame: (bytes, width, height) => decodeXpraPng(python, bytes, width, height), signal: AbortSignal.timeout(5000) })
  socket.dispatchEvent(new Event('open'))
  socket.receive(viewerMessage(1, image))
  assert.deepEqual(await frame, { seq: 1, timestamp: 123456, encoding: 'png', width: 1, height: 1,
    frameDigest: createHash('sha256').update(image).digest('hex'), decodedSha256: sha256 })
})

test('rejects replay, changed PNG data and dimensions inconsistent with the PNG', () => {
  const message = viewerMessage(2, image)
  assert.throws(() => parseModeAFrame(message, 2), /frame order/u)
  message[24] ^= 1
  assert.throws(() => parseModeAFrame(message), /digest mismatch/u)
  message.writeUInt32BE(2, 8)
  assert.throws(() => parseModeAFrame(message), /PNG dimensions/u)
})

test('rejects raw Xpra messages, closes without a frame and honors cancellation', async () => {
  for (const [interrupt, expected] of [
    [socket => socket.receive(draw), /Invalid QGF1/u],
    [socket => socket.dispatchEvent(new Event('close')), /closed before a decoded frame/u],
    [(_socket, controller) => controller.abort(new Error('Cancelled')), /Cancelled/u],
  ]) {
    const socket = new MockSocket()
    const controller = new AbortController()
    const pending = firstXpraFrame(socket, { signal: controller.signal, decodeFrame: assert.fail })
    interrupt(socket, controller)
    await assert.rejects(pending, expected)
  }
})

test('rejects a PNG with matching metadata but invalid compressed pixels', () => {
  assert.throws(() => decodeXpraPng(python, image, 2, 1), { status: 1 })
  assert.throws(() => decodeXpraPng(python, png(Buffer.from([1, 2, 3])), 1, 1), { status: 1 })
})

function binaryMessage(payload) {
  const header = payload.length < 126
    ? Buffer.from([0x82, payload.length])
    : Buffer.from([0x82, 126, payload.length >> 8, payload.length & 255])
  return Buffer.concat([header, payload])
}

test('reads consecutive QGF1 messages over a loopback WebSocket without sending data', { timeout: 6000 }, async t => {
  const server = createServer()
  let backend
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  t.after(() => {
    backend?.destroy()
    server.close()
  })
  await listening
  const origin = 'http://127.0.0.1:' + server.address().port
  const next = png(deflateSync(Buffer.from([0, 45, 46, 47, 255])))
  let received = 0
  server.once('upgrade', (req, socket, head) => {
    backend = socket
    received += head.length
    socket.on('data', bytes => { received += bytes.length })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Protocol: binary\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.write(binaryMessage(viewerMessage(1, image)))
    socket.write(binaryMessage(viewerMessage(2, next)))
  })
  const socket = new WebSocket(origin, ['binary', 'qgis.fixture'])
  socket.binaryType = 'arraybuffer'
  const messages = []
  const done = Promise.withResolvers()
  socket.onmessage = event => {
    messages.push(event.data)
    if (messages.length === 2) done.resolve()
  }
  await done.promise
  const first = parseModeAFrame(messages[0])
  const second = parseModeAFrame(messages[1], first.seq)
  assert.deepEqual(second.png, next)
  assert.notEqual(second.frameDigest, first.frameDigest)
  assert.equal(received, 0)
})

test('the private relay drops out-of-order draws and invalidates its last good image on corrupt PNG', { timeout: 6000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qgis-wire-'))
  const endpoint = join(directory, 'desktop.sock')
  const server = createServer()
  t.after(async () => {
    server.close()
    await rm(directory, { recursive: true, force: true })
  })
  const listening = once(server, 'listening')
  server.listen(endpoint)
  await listening
  const corrupt = png(Buffer.from([1, 2, 3]))
  for (const [packets, count] of [
    [[draw], 0],
    [[hello, window, wire(image, { index: 7 }), draw, wire(corrupt, { index: 7 }), draw], 1],
  ]) {
    server.once('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
        + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      socket.once('data', () => socket.write(binaryMessage(Buffer.concat(packets))))
    })
    const closed = Promise.withResolvers()
    const frames = []
    const relay = new ModeAFrameRelay(endpoint, Date.now() + 5000, () => frames.length + 1,
      frame => frames.push(frame), closed.resolve)
    t.after(() => relay.stop())
    await closed.promise
    assert.equal(frames.length, count)
    if (count) assert.deepEqual(frames[0].png, image)
    assert.equal(relay.getLatestFrame(), undefined)
  }
})
