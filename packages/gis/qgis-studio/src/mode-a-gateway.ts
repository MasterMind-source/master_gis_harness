/** Owner-only WebSocket admission. The sandboxed viewer receives binary frames from its parent. */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { ModeAFrameRelay, websocketAccept, type ModeAFrame } from './mode-a-frame-relay.ts'
import type { QgisStudio } from './index.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { StudioError } from './protocol.ts'

const path = '/api/gis/qgis-studio/desktop'
const protocol = 'binary'

/** Apply sandbox to the iframe and these response headers to the Host's viewer document.
 * The parent owns the authenticated socket and transfers a MessagePort to the opaque-origin frame.
 */
export const modeAViewer = Object.freeze({
  client: 'png',
  frameFormat: 'QGF1',
  transport: 'websocket',
  subprotocol: protocol,
  sandbox: 'allow-scripts',
  referrerPolicy: 'no-referrer',
  headers: Object.freeze({
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'; sandbox allow-scripts; "
      + "script-src 'self'; style-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'",
    'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  }),
})

/** Owner identity supplied by the Host connection service. */
export interface ModeAPeer {
  readonly id: string
  readonly principal: { readonly kind: string }
  readonly signal: AbortSignal
}

/** Optional Host services used by the same admission path as the API gateway. */
export interface ModeAHost {
  webServer: {
    getOrigin(): string
    registerUpgrade(route: {
      path: string
      handler(req: IncomingMessage, socket: Duplex, head: Buffer): void
    }): () => void
  }
  connection: {
    admitConnection(req: IncomingMessage): { rejection: 401 | 403 | 409 } | {
      peer: ModeAPeer
      release(): Promise<void>
    }
  }
}

interface Stream {
  lease: ProjectLease
  endpoint: string
  seq: number
  relay?: ModeAFrameRelay
  ticket?: {
    protocol: string
    peer: ModeAPeer
    expiresAt: number
  }
}

function matches(key: LeaseKey, lease: ProjectLease) {
  return lease.mode === 'mode_a' && key.projectId === lease.projectId
    && key.sessionId === lease.sessionId && key.leaseGeneration === lease.leaseGeneration
}

function target({ sessionId, projectId, leaseGeneration }: LeaseKey) {
  return path + '?' + new URLSearchParams({ sessionId, projectId, leaseGeneration: String(leaseGeneration) }).toString()
}

function reject(socket: Duplex, code: number) {
  socket.end('HTTP/1.1 ' + String(code) + ' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => {
    socket.destroy()
  })
}

/** One binary WS message per complete frame. Big-endian QGF1 layout in bytes:
 * ASCII QGF1 at 0, uint32 seq at 4 (starts at 1 per lease), uint32 width/height at 8/12,
 * uint64 Unix milliseconds at 16, SHA-256 at 24..55, then raw PNG at 56 through EOF.
 * Viewers send no data. Slow viewers may skip intermediate sequence numbers.
 */
export const modeAFrameHeaderBytes = 56

function sendFrame(socket: Duplex, frame: ModeAFrame) {
  const length = modeAFrameHeaderBytes + frame.png.length
  const prefix = length < 126 ? 2 : length <= 65535 ? 4 : 10
  const bytes = Buffer.alloc(prefix + length)
  bytes[0] = 0x82
  bytes[1] = prefix === 2 ? length : prefix === 4 ? 126 : 127
  if (prefix === 4) bytes.writeUInt16BE(length, 2)
  if (prefix === 10) bytes.writeBigUInt64BE(BigInt(length), 2)
  bytes.write(modeAViewer.frameFormat, prefix)
  bytes.writeUInt32BE(frame.seq, prefix + 4)
  bytes.writeUInt32BE(frame.width, prefix + 8)
  bytes.writeUInt32BE(frame.height, prefix + 12)
  bytes.writeBigUInt64BE(BigInt(frame.timestamp), prefix + 16)
  bytes.write(frame.frameDigest, prefix + 24, 'hex')
  frame.png.copy(bytes, prefix + modeAFrameHeaderBytes)
  socket.write(bytes)
}

function view(stream: Stream, socket: Duplex, key: string, deadline: number, signal: AbortSignal) {
  let waiting = false
  const publish = (frame: ModeAFrame) => {
    if (socket.destroyed) return
    if (!socket.writableNeedDrain) {
      sendFrame(socket, frame)
      return
    }
    if (waiting) return
    waiting = true
    socket.once('drain', () => {
      waiting = false
      const latest = relay.getLatestFrame()
      if (latest && !socket.destroyed) sendFrame(socket, latest)
    })
  }
  const relay: ModeAFrameRelay = new ModeAFrameRelay(stream.endpoint, deadline, () => ++stream.seq, publish, () => {
    delete stream.relay
    socket.destroy()
  })
  stream.relay = relay
  const stop = () => { relay.stop() }
  signal.addEventListener('abort', stop, { once: true })
  socket.once('close', () => {
    signal.removeEventListener('abort', stop)
    stop()
  })
  socket.once('end', stop)
  socket.once('error', stop)
  // Even a partial first frame is disallowed. No browser payload is ever parsed as Xpra.
  socket.once('data', () => {
    socket.write(Buffer.from([0x88, 2, 0x03, 0xf0])) // Policy violation (1008).
    stop()
  })
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
    + 'Sec-WebSocket-Protocol: ' + protocol + '\r\nSec-WebSocket-Accept: ' + websocketAccept(key) + '\r\n\r\n')
}

/** One outstanding single-use ticket per desktop. Only the Host may mint one for an admitted owner. */
export class ModeAGateway {
  private readonly streams = new Map<string, Stream>()

  constructor(private readonly studio: Pick<QgisStudio, 'lease' | 'onLeaseChange'>, private readonly ttlMs: number) {
    studio.onLeaseChange((lease) => {
      const stream = this.streams.get(lease.sessionId)
      if (stream && !matches(stream.lease, lease)) this.revoke(lease.sessionId)
    })
  }

  /** @internal Bind a ready Xpra socket to the exact generation that started it. */
  attach(lease: ProjectLease, endpoint: string): void {
    if (!matches(lease, this.studio.lease(lease.sessionId))) throw new StudioError('STALE_LEASE')
    this.revoke(lease.sessionId)
    this.streams.set(lease.sessionId, { lease, endpoint, seq: 0 })
  }

  /** @internal Destroy pending and connected transports synchronously before desktop shutdown. */
  revoke(sessionId: string): void {
    const stream = this.streams.get(sessionId)
    this.streams.delete(sessionId)
    stream?.relay?.stop()
  }

  private current(key: LeaseKey) {
    const stream = this.streams.get(key.sessionId)
    if (!stream || !matches(key, stream.lease) || !matches(key, this.studio.lease(key.sessionId))) {
      throw new StudioError('STALE_LEASE')
    }
    return stream
  }

  /** Read the live desktop for action approval and re-check immediately before execution.
   * @param key - Session, project and active desktop generation.
   * @returns A detached PNG snapshot, or undefined while disconnected or awaiting a complete image.
   * @throws StudioError with STALE_LEASE after revocation or a generation mismatch.
   */
  getLatestFrame(key: LeaseKey): ModeAFrame | undefined {
    return this.current(key).relay?.getLatestFrame()
  }

  /** Issue a single-use ticket for the active desktop.
   * @param key - Host-authorized Session and current project generation.
   * @param peer - Authenticated owner from the gateway invocation.
   * @returns Connection arguments for the parent page. Keep protocols out of URLs, logs and frame content.
   */
  mint(key: LeaseKey, peer: ModeAPeer): {
    url: string
    protocols: string[]
    expiresAt: number
    backend: 'xpra'
    viewer: typeof modeAViewer
  } {
    if (peer.principal.kind !== 'owner' || peer.signal.aborted) throw new StudioError('STALE_LEASE')
    const stream = this.current(key)
    const credential = 'qgis.' + randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + this.ttlMs
    stream.ticket = { protocol: credential, peer, expiresAt }
    return { url: target(key), protocols: [protocol, credential], expiresAt, backend: 'xpra', viewer: modeAViewer }
  }

  private verify(req: IncomingMessage, origin: string) {
    const headers = req.headers
    const key = headers['sec-websocket-key']
    if (headers.origin !== origin || headers.host !== new URL(origin).host || req.method !== 'GET'
      || headers.upgrade?.toLowerCase() !== 'websocket' || headers['sec-websocket-version'] !== '13'
      || !key || !/^[A-Za-z0-9+/]{21}[AQgw]==$/u.test(key)) return
    const sessionId = new URL(req.url ?? '/', origin).searchParams.get('sessionId')
    if (!sessionId) return
    const stream = this.streams.get(sessionId)
    const ticket = stream?.ticket
    if (!stream || !ticket || ticket.expiresAt <= Date.now() || ticket.peer.signal.aborted
      || req.url !== target(stream.lease)
      || headers['sec-websocket-protocol']?.split(',').map(value => value.trim()).join(',') !== protocol + ',' + ticket.protocol) return
    this.current(stream.lease)
    return { stream, ticket, key }
  }

  /** Admit owner connections on the Host upgrade route.
   * @param host - The same Web server and connection service used by the API gateway.
   * @returns Disposer removing the route, dropping outstanding tickets and releasing admitted peers.
   */
  register({ webServer, connection }: ModeAHost): () => Promise<void> {
    const releases = new Set<Promise<void>>()
    const unregister = webServer.registerUpgrade({
      path,
      handler: (req, socket, head) => {
        socket.on('error', () => socket.destroy())
        try {
          const verified = this.verify(req, webServer.getOrigin())
          if (!verified) {
            reject(socket, 403)
            return
          }
          const { stream, ticket, key } = verified
          const admission = connection.admitConnection(req)
          if ('rejection' in admission) {
            reject(socket, admission.rejection)
            return
          }
          const { peer } = admission
          const closed = Promise.withResolvers<void>()
          const done = closed.promise.then(async () => {
            await admission.release()
          }).catch((error: unknown) => {
            console.error('QGIS Studio peer release failed', error)
          })
          releases.add(done)
          void done.then(() => { releases.delete(done) })
          if (socket.destroyed) {
            closed.resolve()
            return
          }
          socket.once('close', () => { closed.resolve() })
          if (peer.principal.kind !== 'owner' || peer.id !== ticket.peer.id || peer.signal.aborted) {
            reject(socket, 403)
            return
          }
          delete stream.ticket
          if (stream.relay || head.length) {
            reject(socket, stream.relay ? 409 : 403)
            return
          }
          const lifetime = AbortSignal.any([peer.signal, ticket.peer.signal])
          lifetime.throwIfAborted()
          view(stream, socket, key, ticket.expiresAt, lifetime)
        } catch {
          // Malformed requests, lost leases and unavailable Host services cannot authorize an upgrade.
          socket.destroy()
        }
      },
    })
    return async () => {
      unregister()
      for (const stream of this.streams.values()) {
        delete stream.ticket
        stream.relay?.stop()
      }
      await Promise.all(releases)
    }
  }
}
