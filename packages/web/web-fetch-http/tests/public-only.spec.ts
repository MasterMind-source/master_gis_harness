import type { LookupAddress } from 'node:dns'
import { once } from 'node:events'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { RequestOptions } from 'node:https'
import { isIP, type AddressInfo, type Server } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { fetchPublicBytes, HttpFetchProvider } from '@deepseek-ai/dsh-web-fetch-http'

const { lookup, connect } = vi.hoisted(() => ({
  lookup: vi.fn<(host: string, options: { all: true; order: 'verbatim' }) => Promise<LookupAddress[]>>(),
  connect: vi.fn<(options: RequestOptions, receive: (message: IncomingMessage) => void) => ReturnType<typeof request>>(),
}))
vi.mock('node:dns/promises', () => ({ lookup }))
vi.mock('node:https', async importOriginal => ({ ...await importOriginal<typeof import('node:https')>(), request: connect }))

const options = { url: 'https://data.test:8443/start', maxBytes: 4, timeoutMs: 5000 }
const limits = {
  publicOnly: true, maxResponseBytes: 4, maxBodyChars: 4, maxRedirects: 2, timeoutMs: 5000, userAgent: 'test/1',
}
const v4 = '8.8.8.8'
const v6 = '2606:4700:4700::1111'
const record = (address: string) => ({ address, family: isIP(address) })
const blocked = { code: 'WEB_BLOCKED_URL' }

beforeEach(() => {
  lookup.mockReset().mockResolvedValue([record(v4)])
  connect.mockReset().mockImplementation(() => { throw new Error('unexpected socket') })
})

describe('public destination policy', () => {
  it.each(['http://data.test', 'ftp://data.test', 'file:///x', 'https://user@data.test', 'https://:pass@data.test'])(
    'rejects %s before DNS', async (url) => {
      await expect(new HttpFetchProvider(limits).fetch({ url })).rejects.toMatchObject({
        code: url.startsWith('https:') ? 'WEB_BLOCKED_URL' : 'WEB_INVALID_URL',
      })
      expect(lookup).not.toHaveBeenCalled()
      expect(connect).not.toHaveBeenCalled()
    },
  )

  it.each([
    '0.1.2.3', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.168.0.1', '198.18.0.1', '198.19.255.255',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fdff::1', 'fe80::1', 'febf::1', 'ff02::1', '2001:db8::1', '100::1', 'fec0::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1', '::ffff:808:808', '::192.168.1.1', '::ffff:0:7f00:1',
    '64:ff9b::a9fe:a9fe', '64:ff9b:1::a00:1', '2002:7f00:1::1', '2002:c0a8:100:0:1:2:3:4',
    '2001:0:7f00:1::f7f7:f7f7', '2001:0:808:808::80ff:fffe',
  ])('blocks %s as a literal and as a mixed DNS answer', async (address) => {
    const host = isIP(address) === 6 ? `[${address}]` : address
    await expect(fetchPublicBytes({ ...options, url: `https://${host}/` })).rejects.toMatchObject(blocked)
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockResolvedValue([record(v6), record(v4), record(address)])
    await expect(fetchPublicBytes(options)).rejects.toMatchObject(blocked)
    expect(connect).not.toHaveBeenCalled()
  })

  it.each(['198.18.0.0', '198.19.255.255', '::ffff:198.18.5.6', '0:0:0:0:0:FFFF:C613:FFFF'])(
    'redacts the fake-IP diagnostic for a mixed DNS answer containing %s', async (address) => {
      lookup.mockResolvedValue([record(v6), record('::1'), record(v4), record(address)])
      const error: unknown = await new HttpFetchProvider(limits).fetch({ url: options.url }).catch((error: unknown) => error)
      expect(error).toMatchObject({ ...blocked, subcode: 'FAKE_IP_PROXY_DETECTED' })
      expect(error).toHaveProperty('message', 'Suspected proxy synthetic address. Stop retrying until the proxy DNS configuration is corrected.')
      expect(error).not.toHaveProperty('cause')
      expect(connect).not.toHaveBeenCalled()
    },
  )

  it('rejects empty, malformed, scoped and mismatched answers', async () => {
    for (const records of [[], [record('invalid')], [record(v6 + '%eth0')], [{ address: v4, family: 6 }]]) {
      lookup.mockResolvedValue(records)
      await expect(fetchPublicBytes(options)).rejects.toMatchObject(blocked)
    }
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    { maxBytes: NaN }, { maxBytes: 0 }, { timeoutMs: 0 }, { timeoutMs: 2_147_483_648 },
    { maxRedirects: -1 }, { maxRedirects: Infinity },
  ])('requires bounded limits before lookup for %o', async (overrides) => {
    await expect(fetchPublicBytes({ ...options, ...overrides })).rejects.toThrow(RangeError)
    expect(lookup).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it('aborts pending resolution without connecting when the answer arrives', async () => {
    const controller = new AbortController()
    const pending = Promise.withResolvers<LookupAddress[]>()
    const started = Promise.withResolvers<undefined>()
    lookup.mockImplementation(() => {
      started.resolve(undefined)
      return pending.promise
    })
    const fetch = fetchPublicBytes({ ...options, signal: controller.signal })
    await started.promise
    controller.abort()
    await expect(fetch).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    pending.resolve([record(v4)])
    await expect(fetchPublicBytes({ ...options, signal: controller.signal })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(connect).not.toHaveBeenCalled()
  })

  it('bounds the DNS wait by the overall timeout', async () => {
    lookup.mockReturnValue(new Promise(() => {}))
    await expect(fetchPublicBytes({ ...options, timeoutMs: 30 })).rejects.toMatchObject({ code: 'WEB_FETCH_TIMEOUT' })
    expect(connect).not.toHaveBeenCalled()
  })
})

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

async function close(server: Server) {
  server.close()
  await once(server, 'close')
}

describe('pinned HTTPS transport', () => {
  let origin: ReturnType<typeof createServer>
  let serve: (req: IncomingMessage, res: ServerResponse) => void

  beforeEach(async () => {
    serve = (_req, res) => { res.end('ok') }
    origin = createServer((req, res) => { serve(req, res) })
    const port = await listen(origin)
    // Capture the TLS request options and exercise the real HTTP parser and streams on loopback.
    connect.mockImplementation((opts, receive) => request({ ...opts, hostname: '127.0.0.1', port }, receive))
  })

  afterEach(async () => {
    origin.closeAllConnections()
    await close(origin)
  })

  it('pins each hop independently and returns only the complete final bytes', async () => {
    lookup.mockResolvedValueOnce([record(v6), record(v4)])
    serve = (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final?q=x#fragment' }).end()
      } else {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'Identity', 'content-length': 4 })
        res.end(Buffer.from([255, 0, 1, 2]))
      }
    }
    const result = await fetchPublicBytes({ ...options, maxRedirects: 1 })
    expect(result).toMatchObject({
      finalUrl: 'https://data.test:8443/final?q=x#fragment', status: 200,
      contentType: 'application/octet-stream', contentLength: 4, resolvedIp: v4,
    })
    expect([...result.body]).toEqual([255, 0, 1, 2])
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(lookup).toHaveBeenCalledWith('data.test', { all: true, order: 'verbatim' })
    expect(connect.mock.calls.map(([opts]) => opts.hostname)).toEqual([v6, v4])
    expect(connect.mock.calls[1]?.[0].path).toBe('/final?q=x')
    for (const [opts] of connect.mock.calls) {
      expect(opts).toMatchObject({
        port: '8443', servername: 'data.test', rejectUnauthorized: true, agent: false,
        headers: { host: 'data.test:8443', 'accept-encoding': 'identity' },
      })
      expect(opts.checkServerIdentity).toBeUndefined()
    }
  })

  it('sends the origin SNI on a TLS handshake and refuses a failed handshake', async () => {
    const https = await vi.importActual<typeof import('node:https')>('node:https')
    let sni: string | undefined
    const tls = createTlsServer({
      SNICallback(name, callback) {
        sni = name
        callback(new Error('no trusted certificate'))
      },
    })
    const port = await listen(tls)
    try {
      connect.mockImplementationOnce((opts, receive) => https.request({ ...opts, hostname: '127.0.0.1', port }, receive))
      await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      expect(sni).toBe('data.test')
    } finally {
      await close(tls)
    }
  })

  it.each([v4, v6, '::808:808', '64:ff9b::808:808', '2002:808:808::1', '2001:0:808:808::f7f7:f7f7'])(
    'pins public literal %s without DNS or DNS SNI', async (address) => {
      const host = isIP(address) === 6 ? `[${address}]` : address
      const result = await fetchPublicBytes({ ...options, url: `https://${host}/` })
      expect(result.resolvedIp).toBe(address)
      expect(lookup).not.toHaveBeenCalled()
      expect(connect.mock.calls[0]?.[0]).toMatchObject({ hostname: address, servername: '', rejectUnauthorized: true, headers: { host } })
    },
  )

  it('bypasses an installed HTTPS proxy even with a public DNS answer', async () => {
    const proxy = createServer()
    const touched = vi.fn()
    proxy.on('connection', (socket) => { touched(); socket.destroy() })
    const port = await listen(proxy)
    const env = { get: (name: string) => name === 'HTTPS_PROXY' ? { value: `http://127.0.0.1:${port}` } : undefined }
    const dispose = await installProxyFromEnvironment(env, () => undefined)
    try {
      serve = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok') }
      const result = await new HttpFetchProvider(limits).fetch({ url: options.url })
      expect(result).toMatchObject({ body: { kind: 'text', content: 'ok' }, truncated: false })
      expect(connect.mock.calls[0]?.[0]).toMatchObject({ hostname: v4, agent: false, headers: { 'user-agent': 'test/1' } })
      expect(touched).not.toHaveBeenCalled()
    } finally {
      await dispose()
      await close(proxy)
    }
  })

  it.each(['https://other.test/', 'http://data.test:8443/', 'https://data.test/', 'https://user@data.test:8443/'])(
    'blocks redirect to %s before a second resolution', async (location) => {
      serve = (_req, res) => { res.writeHead(307, { location }).end() }
      await expect(fetchPublicBytes(options)).rejects.toMatchObject({
        code: location.includes('@') ? 'WEB_BLOCKED_URL' : 'WEB_REDIRECT_BLOCKED',
      })
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(connect).toHaveBeenCalledTimes(1)
    },
  )

  it('refuses a private answer on a same-origin redirect', async () => {
    lookup.mockResolvedValueOnce([record(v4)]).mockResolvedValueOnce([record('::1')])
    serve = (_req, res) => { res.writeHead(308, { location: '/next' }).end() }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject(blocked)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('reports fake IP on a later hop before opening another socket', async () => {
    lookup.mockResolvedValueOnce([record(v4)]).mockResolvedValueOnce([record(v6), record('::ffff:c612:102')])
    serve = (_req, res) => { res.writeHead(308, { location: '/next' }).end() }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ ...blocked, subcode: 'FAKE_IP_PROXY_DETECTED' })
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('stops before resolving a hop beyond the budget', async () => {
    serve = (_req, res) => { res.writeHead(301, { location: '/' }).end() }
    await expect(fetchPublicBytes({ ...options, maxRedirects: 1 })).rejects.toMatchObject({ code: 'WEB_REDIRECT_BLOCKED' })
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it.each(['gzip', 'br', 'deflate', 'identity, gzip'])('rejects %s before reading the body', async (encoding) => {
    serve = (_req, res) => { res.writeHead(200, { 'content-encoding': encoding }).flushHeaders() }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
  })

  it('rejects compressed transfer coding even without Content-Encoding', async () => {
    serve = (_req, res) => { res.writeHead(200, { 'transfer-encoding': 'gzip, chunked' }).end('x') }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
  })

  it('rejects an incomplete response instead of returning a prefix', async () => {
    serve = (_req, res) => {
      res.writeHead(200, { 'content-length': 4 })
      res.write('xx', () => { res.destroy() })
    }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it.each([300, 304, 404, 500])('rejects HTTP %i', async (status) => {
    serve = (_req, res) => { res.writeHead(status).end() }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('rejects an over-limit declaration before receiving body bytes', async () => {
    serve = (_req, res) => { res.writeHead(200, { 'content-length': 5 }).flushHeaders() }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE' })
  })

  it('closes an overflowing chunked response immediately without waiting for EOF', async () => {
    const closed = Promise.withResolvers<undefined>()
    serve = (_req, res) => {
      res.once('close', () => { closed.resolve(undefined) })
      res.write('éé')
      res.write('x')
    }
    await expect(fetchPublicBytes(options)).rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE' })
    await closed.promise
  })

  it('allows exactly the byte limit and rejects character overflow in public mode', async () => {
    serve = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('éé')
      res.end()
    }
    const result = await fetchPublicBytes(options)
    expect(result.contentLength).toBeNull()
    expect(result.body.byteLength).toBe(4)
    await expect(new HttpFetchProvider({ ...limits, maxBodyChars: 1 }).fetch({ url: options.url }))
      .rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE' })
  })

  it('destroys an unfinished response on cancellation', async () => {
    const controller = new AbortController()
    const closed = Promise.withResolvers<undefined>()
    serve = (_req, res) => {
      res.once('close', () => { closed.resolve(undefined) })
      res.write('x')
    }
    connect.mockImplementationOnce((opts, receive) => request({
      ...opts, hostname: '127.0.0.1', port: (origin.address() as AddressInfo).port,
    }, (res) => {
      receive(res)
      res.once('data', () => { controller.abort() })
    }))
    await expect(fetchPublicBytes({ ...options, signal: controller.signal })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    await closed.promise
  })
})
