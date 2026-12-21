/** Deterministic Xpra wire fixtures for mock sockets and a loopback WebSocket. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { decodeXpraPng, encodePacket, firstXpraFrame, XpraPackets } from './mode-a-protocol.mjs'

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
  sent = []
  send(bytes) { this.sent.push(...new XpraPackets().push(bytes)) }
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

test('negotiates hello and window mapping and returns a hash of decoded pixels', async () => {
  const socket = new MockSocket()
  const frame = firstXpraFrame(socket, { version: '6.3.1',
    decodeFrame: (bytes, width, height) => decodeXpraPng(python, bytes, width, height), signal: AbortSignal.timeout(5000) })
  socket.dispatchEvent(new Event('open'))
  assert.equal(socket.sent[0][0], 'hello')
  assert.equal(socket.sent[0][1].rencodeplus, true)
  assert.deepEqual(socket.sent[0][1]['encodings.core'], ['png'])
  socket.receive(Buffer.concat([hello, window]))
  assert.deepEqual(socket.sent[1].slice(0, 6), ['map-window', 1, 0, 0, 1, 1])
  socket.receive(Buffer.concat([wire(image, { index: 7 }), draw]))
  assert.deepEqual(await frame, { serverVersion: '6.3.1', encoding: 'png', width: 1, height: 1, decodedSha256: sha256 })
})

test('rejects a draw before negotiation, closes without a frame and honors cancellation', async () => {
  for (const [interrupt, expected] of [
    [socket => socket.receive(draw), /before negotiation/u],
    [socket => socket.dispatchEvent(new Event('close')), /closed before a decoded draw/u],
    [(_socket, controller) => controller.abort(new Error('Cancelled')), /Cancelled/u],
  ]) {
    const socket = new MockSocket()
    const controller = new AbortController()
    const pending = firstXpraFrame(socket, { version: '6.3.1', signal: controller.signal, decodeFrame: assert.fail })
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

test('receives framed Xpra packets over a real loopback WebSocket', { timeout: 6000 }, async t => {
  const server = createServer()
  const connections = new Set()
  server.on('connection', socket => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    const stopped = new Promise(resolve => server.close(resolve))
    for (const socket of connections) socket.destroy()
    await stopped
  })
  await listening
  const origin = 'http://127.0.0.1:' + server.address().port
  server.once('upgrade', (req, socket) => {
    if (req.headers.origin !== origin || req.headers.cookie !== 'owner=fixture') {
      socket.end('HTTP/1.1 403 Rejected\r\nConnection: close\r\n\r\n')
      return
    }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Protocol: binary\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.once('data', () => {
      socket.write(binaryMessage(hello.subarray(0, 5)))
      socket.write(binaryMessage(Buffer.concat([hello.subarray(5), window, wire(image, { index: 7 }), draw])))
    })
  })
  const socket = new WebSocket(origin, { protocols: ['binary', 'qgis.fixture'], headers: { origin, cookie: 'owner=fixture' } })
  t.after(() => socket.close())
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
  const frame = await firstXpraFrame(socket, { version: '6.3.1',
    decodeFrame: (bytes, width, height) => decodeXpraPng(python, bytes, width, height), signal: AbortSignal.timeout(5000) })
  assert.equal(frame.decodedSha256, sha256)
})
