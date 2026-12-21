/** The unencrypted rencodeplus packet exchange used by the Xpra HTML5 client. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { inflateSync } from 'node:zlib'

const maxPacketBytes = 16 * 1024 * 1024
const rencodeplus = 0x10
const terminator = 127

function encode(value) {
  if (Array.isArray(value)) return Buffer.concat([Buffer.from(';'), ...value.map(encode), Buffer.from([terminator])])
  if (typeof value === 'string') return Buffer.from(Buffer.byteLength(value) + ':' + value)
  if (typeof value === 'number') return Buffer.from('=' + value + String.fromCharCode(terminator))
  if (typeof value === 'boolean') return Buffer.from([value ? 67 : 68])
  return Buffer.concat([Buffer.from('<'), ...Object.entries(value).flat().map(encode), Buffer.from([terminator])])
}

function decode(bytes) {
  let offset = 0
  const read = length => {
    assert(length >= 0 && length <= bytes.length - offset, 'Truncated rencodeplus value')
    const part = bytes.subarray(offset, offset + length)
    offset += length
    return part
  }
  const ascii = (start, accepts) => {
    const first = start
    while (accepts(bytes[start])) start++
    return bytes.toString('ascii', first, start)
  }
  const item = depth => {
    assert(depth < 64, 'Nested rencodeplus value exceeds the acceptance limit')
    const tag = read(1)[0]
    if (tag < 44) return tag
    if (tag === 44) return read(8).readDoubleBE()
    if (tag >= 48 && tag <= 57) {
      const digits = ascii(offset - 1, code => code >= 48 && code <= 57)
      offset += digits.length - 1
      const type = read(1)[0]
      assert(type === 47 || type === 58, 'Invalid rencodeplus string delimiter')
      const data = read(Number(digits))
      return type === 47 ? data : data.toString('utf8')
    }
    if (tag === 61) {
      const digits = ascii(offset, code => code === 45 || (code >= 48 && code <= 57))
      offset += digits.length
      assert(/^-?\d+$/u.test(digits) && read(1)[0] === terminator, 'Invalid rencodeplus integer')
      return Number(digits)
    }
    if (tag === 62 || tag === 63 || tag === 64) return read(2 ** (tag - 62)).readIntBE(0, 2 ** (tag - 62))
    if (tag === 65) return Number(read(8).readBigInt64BE())
    if (tag === 66) return read(4).readFloatBE()
    if (tag === 67 || tag === 68) return tag === 67
    if (tag === 69) return null
    if (tag >= 70 && tag <= 101) return 69 - tag
    if (tag >= 128 && tag <= 191) return read(tag - 128).toString('utf8')
    const dict = tag === 60 || (tag >= 102 && tag <= 126)
    const indefinite = tag === 59 || tag === 60
    assert(dict || indefinite || tag >= 192, 'Unsupported rencodeplus tag ' + tag)
    const result = dict ? Object.create(null) : []
    const count = indefinite ? Infinity : dict ? tag - 102 : tag - 192
    for (let i = 0; i < count; i++) {
      if (indefinite && bytes[offset] === terminator) break
      const value = item(depth + 1)
      if (dict) result[value] = item(depth + 1)
      else result.push(value)
    }
    if (indefinite) read(1)
    return result
  }
  const value = item(0)
  assert.equal(offset, bytes.length, 'Trailing rencodeplus data')
  return value
}

/** Encode an uncompressed Xpra control packet for the private WebSocket. */
export function encodePacket(packet) {
  const payload = encode(packet)
  const header = Buffer.from([80, rencodeplus, 0, 0, 0, 0, 0, 0])
  header.writeUInt32BE(payload.length, 4)
  return Buffer.concat([header, payload])
}

/** Parse packet headers across WebSocket messages and restore Xpra's separate binary fields. */
export class XpraPackets {
  *push(bytes) {
    this.#pending = Buffer.concat([this.#pending, bytes])
    while (this.#pending.length >= 8) {
      const [magic, flags, compression, index] = this.#pending
      const length = this.#pending.readUInt32BE(4)
      assert(magic === 80 && length > 0 && length <= maxPacketBytes, 'Invalid Xpra packet header')
      assert((flags & ~0x08) === (index ? 0 : rencodeplus), 'Unexpected Xpra packet encoding')
      assert(compression <= 9, 'Unexpected Xpra packet compression')
      if (this.#pending.length < 8 + length) return
      let payload = this.#pending.subarray(8, 8 + length)
      this.#pending = this.#pending.subarray(8 + length)
      if (compression) payload = inflateSync(payload, { maxOutputLength: maxPacketBytes })
      if (index) {
        this.#fieldBytes += payload.length
        assert(index < 16 && !this.#fields.has(index) && this.#fieldBytes <= maxPacketBytes, 'Invalid Xpra binary field')
        this.#fields.set(index, payload)
        continue
      }
      const packet = decode(payload)
      assert(Array.isArray(packet) && typeof packet[0] === 'string', 'Invalid Xpra control packet')
      for (const [field, value] of this.#fields) {
        assert(field < packet.length, 'Xpra binary field has no matching packet entry')
        packet[field] = value
      }
      this.#fields.clear()
      this.#fieldBytes = 0
      yield packet
    }
  }

  #pending = Buffer.alloc(0)
  #fields = new Map()
  #fieldBytes = 0
}

/** Negotiate an Xpra desktop on socket open, or immediately on an already open socket. */
export async function firstXpraFrame(socket, { version, decodeFrame, signal }) {
  signal.throwIfAborted()
  const packets = new XpraPackets()
  const result = Promise.withResolvers()
  const windows = new Set()
  let serverVersion
  const closed = () => result.reject(new Error('Xpra WebSocket closed before a decoded draw'))
  const aborted = () => result.reject(signal.reason)
  const opened = () => {
    try {
      assert.equal(socket.protocol, 'binary')
      socket.send(encodePacket(['hello', {
        version: version.split(/[-+]/u)[0],
        client_type: 'HTML5',
        rencodeplus: true,
        windows: true,
        keyboard: false,
        mouse: false,
        'network-state': false,
        desktop_size: [1280, 800],
        encoding: 'png',
        encodings: ['png'],
        'encodings.core': ['png'],
        compression_level: 0,
      }]))
    } catch (error) {
      result.reject(error)
    }
  }
  const message = ({ data }) => {
    try {
      assert(data instanceof ArrayBuffer, 'Expected a binary Xpra WebSocket message')
      for (const packet of packets.push(Buffer.from(data))) {
        const [type, id, x, y, width, height, encoding, pixels] = packet
        if (type === 'disconnect' || type === 'challenge') throw new Error('Xpra refused the desktop handshake')
        if (type === 'hello') {
          assert.equal(serverVersion, undefined, 'Repeated Xpra server hello')
          assert(typeof id?.version === 'string' && /^\d+\.\d+/u.test(id.version), 'Missing Xpra server version')
          serverVersion = id.version
        } else if (type === 'new-window' || type === 'new-override-redirect') {
          assert(serverVersion && Number.isInteger(id), 'Xpra announced a window before negotiation')
          windows.add(id)
          if (type === 'new-window') socket.send(encodePacket(['map-window', id, x, y, width, height, {}, {}]))
        } else if (type === 'draw') {
          assert(serverVersion && windows.has(id), 'Xpra draw arrived before negotiation or window creation')
          assert.equal(encoding, 'png')
          assert(Buffer.isBuffer(pixels) && pixels.length > 0, 'Xpra draw has no PNG data')
          result.resolve({ serverVersion, encoding, width, height, ...decodeFrame(pixels, width, height) })
          return
        }
      }
    } catch (error) {
      result.reject(error)
    }
  }
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('message', message)
  socket.addEventListener('close', closed, { once: true })
  socket.addEventListener('error', closed, { once: true })
  signal.addEventListener('abort', aborted, { once: true })
  if (socket.readyState === WebSocket.OPEN) opened()
  else socket.addEventListener('open', opened, { once: true })
  try {
    return await result.promise
  } finally {
    socket.removeEventListener('open', opened)
    socket.removeEventListener('message', message)
    socket.removeEventListener('close', closed)
    socket.removeEventListener('error', closed)
    signal.removeEventListener('abort', aborted)
  }
}

/** Decode PNG pixels with the host's PyQGIS Qt image reader and verify the draw dimensions. */
export function decodeXpraPng(python, bytes, width, height) {
  assert(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    && width * height <= 4_194_304, 'Invalid Xpra draw dimensions')
  const decodedSha256 = execFileSync(python, ['-I', '-B', '-c', `
import hashlib, sys
from qgis.PyQt.QtGui import QImage
data = sys.stdin.buffer.read()
expected = tuple(map(int, sys.argv[1:]))
assert data[:8] == b"\\x89PNG\\r\\n\\x1a\\n" and data[12:16] == b"IHDR"
assert tuple(int.from_bytes(data[i:i+4], "big") for i in (16, 20)) == expected
image = QImage.fromData(data, b"PNG").convertToFormat(QImage.Format.Format_RGBA8888)
assert not image.isNull() and (image.width(), image.height()) == expected, "Invalid Xpra PNG data"
pixels = image.constBits()
pixels.setsize(image.sizeInBytes())
print(hashlib.sha256(pixels).hexdigest())
`, String(width), String(height)], {
    input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, killSignal: 'SIGKILL',
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', QT_QPA_PLATFORM: 'offscreen' },
  }).trim()
  assert.match(decodedSha256, /^[a-f0-9]{64}$/u)
  return { decodedSha256 }
}
