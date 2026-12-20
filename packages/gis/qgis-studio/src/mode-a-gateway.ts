/** Owner-only WebSocket admission. The sandboxed viewer receives binary frames from its parent. */
import { createHash, randomBytes } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { QgisStudio } from './index.ts'
import type { LeaseKey, ProjectLease } from './project.ts'
import { StudioError } from './protocol.ts'

const path = '/api/gis/qgis-studio/desktop'
const protocol = 'binary'

/** Apply sandbox to the iframe and these response headers to the Host's viewer document.
 * The parent owns the authenticated socket and transfers a MessagePort to the opaque-origin frame.
 */
export const modeAViewer = Object.freeze({
  client: 'xpra-html5',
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
  sockets: Set<Duplex>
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

// Rebuild both handshakes. Neither credentials nor arbitrary helper response headers cross the proxy.
function proxy(stream: Stream, client: Duplex, head: Buffer, key: string, deadline: number) {
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const upstream = request({
    socketPath: stream.endpoint, agent: false, path: '/', headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Protocol': protocol,
    },
  })
  const timer = setTimeout(() => client.destroy(), Math.max(1, deadline - Date.now()))
  client.once('close', () => {
    clearTimeout(timer)
    upstream.destroy()
  })
  upstream.on('error', () => client.destroy())
  upstream.on('response', (response) => {
    response.destroy()
    client.destroy()
  })
  upstream.once('upgrade', (response, backend, initial) => {
    clearTimeout(timer)
    if (client.destroyed || Date.now() >= deadline || response.statusCode !== 101
      || response.headers.upgrade?.toLowerCase() !== 'websocket' || response.headers['sec-websocket-accept'] !== accept
      || response.headers['sec-websocket-extensions'] !== undefined
      || (response.headers['sec-websocket-protocol'] ?? protocol) !== protocol) {
      backend.destroy()
      client.destroy()
      return
    }
    backend.on('error', () => client.destroy())
    backend.once('close', () => client.destroy())
    client.once('close', () => backend.destroy())
    client.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Protocol: ' + protocol + '\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    if (initial.length) client.write(initial)
    if (head.length) backend.write(head)
    backend.pipe(client).pipe(backend)
  })
  upstream.end()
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
    this.streams.set(lease.sessionId, { lease, endpoint, sockets: new Set() })
  }

  /** @internal Destroy pending and connected transports synchronously before desktop shutdown. */
  revoke(sessionId: string): void {
    const stream = this.streams.get(sessionId)
    this.streams.delete(sessionId)
    if (stream) for (const socket of stream.sockets) socket.destroy()
  }

  private current(key: LeaseKey) {
    const stream = this.streams.get(key.sessionId)
    if (!stream || !matches(key, stream.lease) || !matches(key, this.studio.lease(key.sessionId))) {
      throw new StudioError('STALE_LEASE')
    }
    return stream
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
          const abort = () => socket.destroy()
          const closed = Promise.withResolvers<void>()
          const done = closed.promise.then(async () => {
            stream.sockets.delete(socket)
            peer.signal.removeEventListener('abort', abort)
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
          stream.sockets.add(socket)
          if (peer.principal.kind !== 'owner' || peer.id !== ticket.peer.id || peer.signal.aborted) {
            reject(socket, 403)
            return
          }
          delete stream.ticket
          peer.signal.addEventListener('abort', abort, { once: true })
          proxy(stream, socket, head, key, ticket.expiresAt)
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
        for (const socket of stream.sockets) socket.destroy()
      }
      await Promise.all(releases)
    }
  }
}
