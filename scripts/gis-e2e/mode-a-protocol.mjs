/** Read-only QGF1 viewer and private Xpra packet fixtures. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
export { XpraPackets } from '../../packages/gis/qgis-studio/src/mode-a-frame-relay.ts'

const rencodeplus = 0x10
const terminator = 127

function encode(value) {
  if (Array.isArray(value)) return Buffer.concat([Buffer.from(';'), ...value.map(encode), Buffer.from([terminator])])
  if (typeof value === 'string') return Buffer.from(Buffer.byteLength(value) + ':' + value)
  if (typeof value === 'number') return Buffer.from('=' + value + String.fromCharCode(terminator))
  if (typeof value === 'boolean') return Buffer.from([value ? 67 : 68])
  return Buffer.concat([Buffer.from('<'), ...Object.entries(value).flat().map(encode), Buffer.from([terminator])])
}

/** Encode an uncompressed Xpra control packet for the private WebSocket. */
export function encodePacket(packet) {
  const payload = encode(packet)
  const header = Buffer.from([80, rencodeplus, 0, 0, 0, 0, 0, 0])
  header.writeUInt32BE(payload.length, 4)
  return Buffer.concat([header, payload])
}

/**
 * Decode one binary QGF1 message. All fields are big-endian. The SHA-256 covers
 * the full PNG, independent of transport, presentation and sequence number.
 */
export function parseModeAFrame(data, previousSeq = 0) {
  assert(data instanceof ArrayBuffer || Buffer.isBuffer(data), 'Expected a binary frame')
  const bytes = Buffer.from(data)
  assert(bytes.length >= 89 && bytes.toString('latin1', 0, 4) === 'QGF1', 'Invalid QGF1 frame')
  const seq = bytes.readUInt32BE(4)
  const width = bytes.readUInt32BE(8)
  const height = bytes.readUInt32BE(12)
  const timestamp = Number(bytes.readBigUInt64BE(16))
  const frameDigest = bytes.toString('hex', 24, 56)
  const png = bytes.subarray(56)
  assert(seq > previousSeq && Number.isSafeInteger(timestamp) && timestamp > 0, 'Invalid frame order or timestamp')
  assert(width > 0 && height > 0 && width * height <= 4_194_304
    && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && png.toString('latin1', 12, 16) === 'IHDR'
    && png.readUInt32BE(16) === width && png.readUInt32BE(20) === height, 'Invalid PNG dimensions')
  assert.equal(createHash('sha256').update(png).digest('hex'), frameDigest, 'PNG digest mismatch')
  return { seq, width, height, timestamp, frameDigest, png }
}

/** Subscribe before opening or awaiting other checks. The viewer never writes to the socket. */
export async function firstXpraFrame(socket, { decodeFrame, signal }) {
  signal.throwIfAborted()
  const result = Promise.withResolvers()
  const closed = () => result.reject(new Error('Desktop WebSocket closed before a decoded frame'))
  const aborted = () => result.reject(signal.reason)
  const message = ({ data }) => {
    try {
      assert.equal(socket.protocol, 'binary')
      const { png, ...metadata } = parseModeAFrame(data)
      result.resolve({ ...metadata, encoding: 'png', ...decodeFrame(png, metadata.width, metadata.height) })
    } catch (error) {
      result.reject(error)
    }
  }
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('message', message, { once: true })
  socket.addEventListener('close', closed, { once: true })
  socket.addEventListener('error', closed, { once: true })
  signal.addEventListener('abort', aborted, { once: true })
  try {
    return await result.promise
  } finally {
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
