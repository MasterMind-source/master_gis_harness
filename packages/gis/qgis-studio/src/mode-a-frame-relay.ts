/** The Host terminates Xpra's private WebSocket and publishes complete shadow desktop images. */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import type { Duplex } from 'node:stream'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const maxPacketBytes = 16 * 1024 * 1024
const rencodeplus = 0x10
const terminator = 127

function decode(bytes: Buffer): unknown {
  let offset = 0
  const read = (length: number) => {
    assert(Number.isSafeInteger(length) && length >= 0 && length <= bytes.length - offset, 'Truncated rencodeplus value')
    const part = bytes.subarray(offset, offset + length)
    offset += length
    return part
  }
  const ascii = (start: number, accepts: (code: number) => boolean) => {
    const first = start
    while (start < bytes.length && accepts(bytes.readUInt8(start))) start++
    return bytes.toString('ascii', first, start)
  }
  let remaining = 262144
  const item = (depth: number): unknown => {
    assert(--remaining >= 0, 'Too many rencodeplus entries')
    assert(depth < 64, 'Nested rencodeplus value exceeds the acceptance limit')
    const tag = read(1).readUInt8()
    if (tag < 44) return tag
    if (tag === 44) return read(8).readDoubleBE()
    if (tag >= 48 && tag <= 57) {
      const digits = ascii(offset - 1, code => code >= 48 && code <= 57)
      offset += digits.length - 1
      const type = read(1).readUInt8()
      assert(type === 47 || type === 58, 'Invalid rencodeplus string delimiter')
      const data = read(Number(digits))
      return type === 47 ? data : data.toString('utf8')
    }
    if (tag === 61) {
      const digits = ascii(offset, code => code === 45 || (code >= 48 && code <= 57))
      offset += digits.length
      assert(/^-?\d+$/u.test(digits) && read(1).readUInt8() === terminator, 'Invalid rencodeplus integer')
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
    assert(dict || indefinite || tag >= 192, 'Unsupported rencodeplus tag ' + String(tag))
    const pairs: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const list: unknown[] = []
    const count = indefinite ? Infinity : dict ? tag - 102 : tag - 192
    for (let i = 0; i < count; i++) {
      if (indefinite && bytes[offset] === terminator) break
      const value = item(depth + 1)
      if (dict) {
        assert(typeof value === 'string' || typeof value === 'number', 'Invalid rencodeplus key')
        pairs[value] = item(depth + 1)
      } else list.push(value)
    }
    if (indefinite) read(1)
    return dict ? pairs : list
  }
  const value = item(0)
  assert.equal(offset, bytes.length, 'Trailing rencodeplus data')
  return value
}

/** Incremental Xpra stream decoder shared with the wire fixtures. An indexed field belongs to the next control packet. */
export class XpraPackets {
  private readonly header = Buffer.alloc(8)
  private pending: Buffer = this.header
  private offset = 0
  private readonly fields = new Map<number, Buffer>()
  private fieldBytes = 0;

  /** @param bytes - Ordered binary payload, independent of WebSocket fragmentation.
   * @returns Complete packets with inflated binary fields restored. Discard the stream on any error.
   */
  *push(bytes: Buffer): Generator<unknown[]> {
    while (bytes.length) {
      const copied = bytes.copy(this.pending, this.offset)
      bytes = bytes.subarray(copied)
      this.offset += copied
      if (this.offset < this.pending.length) return
      this.offset = 0
      const compression = this.header.readUInt8(2)
      const index = this.header.readUInt8(3)
      if (this.pending === this.header) {
        const length = this.header.readUInt32BE(4)
        assert(this.header[0] === 80 && length > 0 && length <= maxPacketBytes, 'Invalid Xpra packet header')
        assert((this.header.readUInt8(1) & ~8) === (index ? 0 : rencodeplus), 'Unexpected Xpra packet encoding')
        assert(compression <= 9, 'Unexpected Xpra packet compression')
        this.pending = Buffer.alloc(length)
        continue
      }
      const payload = compression ? inflateSync(this.pending, { maxOutputLength: maxPacketBytes }) : this.pending
      this.pending = this.header
      if (index) {
        this.fieldBytes += payload.length
        assert(index < 16 && !this.fields.has(index) && this.fieldBytes <= maxPacketBytes, 'Invalid Xpra binary field')
        this.fields.set(index, payload)
        continue
      }
      const packet = decode(payload)
      assert(Array.isArray(packet) && typeof packet[0] === 'string', 'Invalid Xpra control packet')
      for (const [field, value] of this.fields) {
        assert(field < packet.length, 'Xpra binary field has no matching packet entry')
        packet[field] = value
      }
      this.fields.clear()
      this.fieldBytes = 0
      yield packet
    }
  }
}

/** A complete desktop. The digest covers the exact PNG bytes, timestamp is Unix time in milliseconds. */
export interface ModeAFrame {
  readonly seq: number
  readonly width: number
  readonly height: number
  readonly timestamp: number
  readonly frameDigest: string
  readonly png: Buffer
}

const signature = Buffer.from('89504e470d0a1a0a', 'hex')

function chunk(name: string, bytes: Buffer) {
  const out = Buffer.alloc(12 + bytes.length)
  out.writeUInt32BE(bytes.length)
  out.write(name, 4)
  bytes.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4)
  return out
}

// Xpra shadow may send only a dirty rectangle. Keep one RGBA backing store so every
// published digest covers the whole display, including unchanged pixels.
function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const da = Math.abs(p - a)
  const db = Math.abs(p - b)
  const dc = Math.abs(p - c)
  return da <= db && da <= dc ? a : db <= dc ? b : c
}

class DesktopImage {
  readonly width: number
  readonly height: number
  readonly id: number
  private readonly rows: Buffer
  private readonly coverage: Uint8Array
  private missing: number

  constructor(id: number, width: number, height: number) {
    assert(width > 0 && height > 0 && width * height <= 4_194_304)
    this.id = id
    this.width = width
    this.height = height
    this.missing = width * height
    this.coverage = new Uint8Array(this.missing)
    this.rows = Buffer.alloc((width * 4 + 1) * height)
  }

  draw(x: number, y: number, width: number, height: number, png: Buffer) {
    assert(width > 0 && height > 0 && x + width <= this.width && y + height <= this.height)
    assert(png.subarray(0, 8).equals(signature) && png.readUInt32BE(8) === 13 && png.toString('latin1', 12, 16) === 'IHDR')
    assert(png.readUInt32BE(16) === width && png.readUInt32BE(20) === height && png[24] === 8)
    assert((png[25] === 2 || png[25] === 6) && png.readUIntBE(26, 3) === 0)
    const channels = png[25] === 2 ? 3 : 4
    const data: Buffer[] = []
    let offset = 8
    while (true) {
      const size = png.readUInt32BE(offset)
      const name = png.toString('latin1', offset + 4, offset + 8)
      const end = offset + 8 + size
      assert(png.readUInt32BE(end) === crc32(png.subarray(offset + 4, end)))
      if (name === 'IDAT') data.push(png.subarray(offset + 8, end))
      else if (name === 'IEND') {
        assert(size === 0 && end + 4 === png.length)
        break
      } else assert(offset === 8 || (/^[a-z][a-zA-Z]{3}$/u.test(name) && !['tRNS', 'acTL'].includes(name)))
      offset = end + 4
    }
    const stride = width * channels + 1
    const raw = inflateSync(Buffer.concat(data), { maxOutputLength: stride * height })
    assert(raw.length === stride * height)
    for (let row = 0; row < height; row++) {
      const filter = raw.readUInt8(row * stride)
      assert(filter <= 4)
      let src = row * stride + 1
      let pixel = (row + y) * this.width + x
      let dst = pixel * 4 + row + y + 1
      for (let col = 0; col < width; col++, pixel++) {
        for (let channel = 0; channel < channels; channel++, src++) {
          const a = col ? raw.readUInt8(src - channels) : 0
          const b = row ? raw.readUInt8(src - stride) : 0
          const c = row && col ? raw.readUInt8(src - stride - channels) : 0
          const delta = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b
            : filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
          raw[src] = raw.readUInt8(src) + delta
          this.rows[dst++] = raw.readUInt8(src)
        }
        if (channels === 3) this.rows[dst++] = 255
        if (!this.coverage[pixel]) {
          this.coverage[pixel] = 1
          this.missing--
        }
      }
    }
    if (this.missing) return
    if (width === this.width && height === this.height) return png
    const header = Buffer.alloc(13)
    header.writeUInt32BE(this.width)
    header.writeUInt32BE(this.height, 4)
    header[8] = 8
    header[9] = 6
    return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(this.rows, { level: 1 })),
      chunk('IEND', Buffer.alloc(0))])
  }
}

function integer(value: unknown) {
  assert(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  return value
}

// Fixed rencodeplus controls for the PNG-only client. Only validated server integers
// occupy variable slots. No browser data or arbitrary packet can enter these templates.
const hello = ';5:hello<7:version5:6.3.111:client_type5:HTML511:rencodeplusC7:windowsC8:keyboardD5:mouseD'
  + '13:network-stateD12:desktop_size;=1280\x7f=800\x7f\x7f8:encoding3:png9:encodings;3:png\x7f'
  + '14:encodings.core;3:png\x7f17:compression_level=0\x7f\x7f\x7f'

function sendMasked(socket: Duplex, opcode: number, payload: Buffer) {
  const mask = randomBytes(4)
  const header = payload.length < 126 ? Buffer.from([128 | opcode, 128 | payload.length])
    : Buffer.from([128 | opcode, 254, payload.length >> 8, payload.length & 255])
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i++) masked[i] = payload.readUInt8(i) ^ mask.readUInt8(i % 4)
  assert(socket.write(Buffer.concat([header, mask, masked])), 'Xpra control stream stalled')
}

function control(socket: Duplex, template: string) {
  const header = Buffer.from([80, rencodeplus, 0, 0, 0, 0, 0, 0])
  header.writeUInt32BE(template.length, 4)
  sendMasked(socket, 2, Buffer.concat([header, Buffer.from(template, 'ascii')]))
}

/** Compute the RFC 6455 response independently for each side of the relay.
 * @param key - The corresponding upgrade request's random key.
 * @returns Base64 WebSocket accept value.
 */
export function websocketAccept(key: string): string {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
}

// The private socket supplies unmasked binary messages. RFC 6455 fragments and
// Xpra packet boundaries are independent, including across intervening pings.
function* readFrames(socket: Duplex): Generator<Buffer | undefined, void> {
  let fragmented = false
  function* take(length: number): Generator<undefined, Buffer> {
    while (true) {
      const bytes: unknown = socket.read(length)
      if (Buffer.isBuffer(bytes)) return bytes
      yield undefined
    }
  }
  while (!socket.destroyed) {
    const header = yield* take(2)
    const flags = header.readUInt8(0)
    const opcode = flags & 15
    const fin = (flags & 128) !== 0
    let size = header.readUInt8(1)
    assert(!(flags & 112) && size < 128)
    if (size === 126) size = (yield* take(2)).readUInt16BE()
    else if (size === 127) size = Number((yield* take(8)).readBigUInt64BE())
    assert(size <= maxPacketBytes + 8)
    if (opcode >= 8) assert(fin && size <= 125 && (opcode === 9 || opcode === 10))
    else {
      assert(opcode === (fragmented ? 0 : 2))
      fragmented = !fin
    }
    const payload = size ? yield* take(size) : Buffer.alloc(0)
    if (opcode === 9) sendMasked(socket, 10, payload)
    else if (opcode !== 10) yield payload
  }
}

/** Owns one private Xpra connection. Closing or losing either transport invalidates the image immediately. */
export class ModeAFrameRelay {
  private readonly upstream
  private readonly timer
  private readonly packets = new XpraPackets()
  private latest: ModeAFrame | undefined
  private desktop?: DesktopImage
  private backend?: Duplex
  private negotiated = false
  private stopped = false
  private readonly publish: (frame: ModeAFrame) => void
  private readonly nextSequence: () => number
  private readonly disconnected: () => void

  constructor(endpoint: string, deadline: number, nextSequence: () => number,
    publish: (frame: ModeAFrame) => void, disconnected: () => void) {
    this.nextSequence = nextSequence
    this.publish = publish
    this.disconnected = disconnected
    const key = randomBytes(16).toString('base64')
    this.upstream = request({
      socketPath: endpoint, agent: false, path: '/', headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Protocol': 'binary',
      },
    })
    const stop = () => { this.stop() }
    this.timer = setTimeout(stop, Math.max(1, deadline - Date.now()))
    this.upstream.on('error', stop)
    this.upstream.on('response', (response) => {
      response.destroy()
      this.stop()
    })
    this.upstream.once('upgrade', (response, socket, initial) => {
      if (this.stopped || Date.now() >= deadline || response.statusCode !== 101
        || response.headers.upgrade?.toLowerCase() !== 'websocket'
        || response.headers['sec-websocket-accept'] !== websocketAccept(key)
        || response.headers['sec-websocket-extensions'] !== undefined
        || (response.headers['sec-websocket-protocol'] ?? 'binary') !== 'binary') {
        socket.destroy()
        this.stop()
        return
      }
      this.backend = socket
      socket.on('error', stop)
      socket.once('end', stop)
      socket.once('close', stop)
      if (initial.length) socket.unshift(initial)
      const frames = readFrames(socket)
      socket.on('readable', () => {
        try {
          while (!this.stopped) {
            const frame = frames.next()
            if (frame.done || !frame.value) return
            for (const packet of this.packets.push(frame.value)) this.consume(socket, packet)
          }
        } catch {
          // Never expose packet contents in diagnostics or retain an unverifiable desktop.
          console.warn('QGIS Studio lost the Xpra frame stream. Reconnect the desktop viewer.')
          this.stop()
        }
      })
      try { control(socket, hello) } catch { this.stop() }
    })
    this.upstream.end()
  }

  private consume(socket: Duplex, packet: unknown[]) {
    const [type, id, x, y, width, height, encoding, pixels, sequence] = packet
    assert(type !== 'disconnect' && type !== 'challenge')
    if (type === 'hello') {
      assert(!this.negotiated && typeof id === 'object' && id !== null && 'version' in id
        && typeof id.version === 'string' && /^\d+\.\d+/u.test(id.version))
      this.negotiated = true
      clearTimeout(this.timer)
      return
    }
    assert(this.negotiated)
    if (type === 'ping') {
      control(socket, `;9:ping_echo=${integer(id)}\x7f=0\x7f=0\x7f=0\x7f=-1\x7f\x7f`)
    } else if (type === 'new-window' || type === 'new-override-redirect') {
      assert(!this.desktop)
      const win = new DesktopImage(integer(id), integer(width), integer(height))
      this.desktop = win
      if (type === 'new-window') {
        control(socket, `;10:map-window=${win.id}\x7f=${integer(x)}\x7f=${integer(y)}\x7f=${win.width}\x7f=${win.height}\x7f<\x7f<\x7f\x7f`)
      }
    } else if (type === 'draw') {
      const win = this.desktop
      assert(win && win.id === id && encoding === 'png' && Buffer.isBuffer(pixels))
      const w = integer(width)
      const h = integer(height)
      const damage = integer(sequence)
      const png = win.draw(integer(x), integer(y), w, h, pixels)
      control(socket, `;15:damage-sequence=${damage}\x7f=${win.id}\x7f=${w}\x7f=${h}\x7f=0\x7f\x7f`)
      if (png) {
        this.latest = { seq: this.nextSequence(), width: win.width, height: win.height, timestamp: Date.now(),
          frameDigest: createHash('sha256').update(png).digest('hex'), png }
        this.publish(this.latest)
      }
    } else if (type === 'lost-window' || type === 'window-resized' || type === 'window-move-resize') {
      throw new Error('Xpra shadow desktop changed')
    }
  }

  /** @returns An independent PNG snapshot, absent until the entire display is known and after disconnect. */
  getLatestFrame(): ModeAFrame | undefined {
    return this.latest && { ...this.latest, png: Buffer.from(this.latest.png) }
  }

  /** Invalidate the snapshot and synchronously destroy pending and upgraded transports. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.latest = undefined
    clearTimeout(this.timer)
    this.upstream.destroy()
    this.backend?.destroy()
    this.disconnected()
  }
}
