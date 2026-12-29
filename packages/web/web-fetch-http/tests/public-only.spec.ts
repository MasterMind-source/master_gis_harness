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
const fakeIp = { ...blocked, subcode: 'FAKE_IP_PROXY_DETECTED' }
const synthetic = record('198.18.0.1')
const publicHost = 'data.example.org'
const publicOptions = { ...options, url: 'https://data.example.org:8443/start' }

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

  it.each([
    '10.1.2.3', '127.0.0.1', '169.254.169.254', '0.0.0.0', '::', '::1', 'fe80::1', 'fc00::1',
    '::ffff:127.0.0.1', '::ffff:198.18.0.1%eth0', '64:ff9b::c612:1', '2001:2:1::', 'invalid', v4, v6,
  ])('opens no socket for synthetic DNS mixed with %s on a public name', async (address) => {
    lookup.mockResolvedValue([synthetic, record(address)])
    await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    ['2001:2::10', '::1'],
    ['2001:2::10', 'fe80::1'],
    ['2001:2::10', '127.0.0.1'],
    ['198.18.0.10', '2001:2::10', '127.0.0.1'],
  ].map(addresses => ({ addresses })))('opens no socket for mixed DNS answers $addresses', async ({ addresses }) => {
    lookup.mockResolvedValue(addresses.map(record))
    await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    'printer', 'localhost', 'dns.localhost', 'db.LOCAL.', 'files.internal', 'nas.lan', 'home.arpa',
    'server.localdomain', 'secret.onion', 'data.invalid', 'data.test', 'x..org', '-x.org', 'x-.org',
    'x_y.org', 'x.a', 'a'.repeat(64) + '.org', 'a.'.repeat(126) + 'org',
  ])('keeps %s out of third-party DNS', async (host) => {
    lookup.mockResolvedValue([synthetic])
    await expect(fetchPublicBytes({ ...options, url: 'https://' + host })).rejects.toMatchObject(fakeIp)
    expect(connect).not.toHaveBeenCalled()
  })

  it.each(['198.18.1.2', '[::ffff:198.19.1.2]', '[2001:2::10]'])('never resolves synthetic literal %s', async (host) => {
    await expect(fetchPublicBytes({ ...options, url: 'https://' + host })).rejects.toMatchObject(blocked)
    expect(lookup).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it('never sends an ordinary lookup failure to DoH', async () => {
    lookup.mockRejectedValue(new Error('lookup failed'))
    await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(connect).not.toHaveBeenCalled()
  })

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

  describe('synthetic DNS fallback', () => {
    const resolver = 'cloudflare-dns.com'
    const a = { name: publicHost, type: 1, data: v4 }
    const aaaa = { name: publicHost, type: 28, data: v6 }
    const alias = { name: publicHost, type: 5, data: 'cdn.example.org' }
    const soa = { name: 'EXAMPLE.org.', type: 6, data: 'ns.example.org. hostmaster.example.org. 1 7200 3600 86400 300' }
    const reply = (type: number, Answer: unknown) => ({
      Status: 0, TC: false, Question: [{ name: 'DATA.example.org.', type }], Answer,
    })
    const chain = (depth: number) => {
      const links = Array.from({ length: depth }, (_, i) => ({
        type: 5, name: i === 0 ? publicHost : `n${i}.org`, data: `n${i + 1}.org.`,
      }))
      return [{ ...a, name: `n${depth}.org` }, ...links.reverse()]
    }
    let respond: (type: number, res: ServerResponse) => void

    beforeEach(() => {
      vi.stubEnv('DSH_DOH_BOOTSTRAP_IP', undefined)
      lookup.mockResolvedValue([synthetic])
      respond = (type, res) => { res.end(JSON.stringify(reply(type, [type === 1 ? a : aaaa]))) }
      serve = (req, res) => {
        if (req.headers.host === resolver) {
          res.setHeader('content-type', 'application/dns-json')
          respond(req.url?.endsWith('type=A') ? 1 : 28, res)
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
        }
      }
    })

    afterEach(() => { vi.unstubAllEnvs() })

    it.each([
      ['198.18.0.0'], ['198.19.255.255'], ['::ffff:198.18.1.1'], ['0:0:0:0:0:FFFF:C613:FFFF'],
      ['198.18.0.2', '::ffff:c613:1'], ['198.18.0.10', '2001:2::10'], ['2001:2::10'],
    ].map(addresses => ({ addresses })))('pins both queries and the origin for $addresses', async ({ addresses }) => {
      lookup.mockResolvedValue(addresses.map(record))
      const result = await fetchPublicBytes(publicOptions)
      expect(result.resolvedIp).toBe(v4)
      expect(lookup).toHaveBeenCalledTimes(1)
      const requests = connect.mock.calls.map(([opts]) => opts)
      expect(requests.map(opts => opts.path)).toEqual([
        '/dns-query?name=data.example.org&type=A', '/dns-query?name=data.example.org&type=AAAA', '/start',
      ])
      for (const opts of requests.slice(0, 2)) {
        expect(opts).toMatchObject({
          hostname: '1.1.1.1', port: 443, servername: resolver, rejectUnauthorized: true, agent: false,
          headers: { host: resolver, accept: 'application/dns-json', 'accept-encoding': 'identity' },
        })
        expect(opts.checkServerIdentity).toBeUndefined()
        expect(opts.signal).toBe(requests[2]?.signal)
      }
      expect(requests[2]).toMatchObject({
        hostname: v4, servername: publicHost, port: '8443', rejectUnauthorized: true, agent: false,
        headers: { host: 'data.example.org:8443' },
      })
    })

    it('uses only the selected Cloudflare bootstrap for both families', async () => {
      vi.stubEnv('DSH_DOH_BOOTSTRAP_IP', '1.0.0.1')
      await fetchPublicBytes(publicOptions)
      await new HttpFetchProvider({ ...limits, dohBootstrapIp: '1.1.1.1' }).fetch({ url: publicOptions.url })
      expect(connect.mock.calls.map(([opts]) => opts.hostname)).toEqual(['1.0.0.1', '1.0.0.1', v4, '1.1.1.1', '1.1.1.1', v4])
    })

    it.each(['', '127.0.0.1', '198.18.0.1', '8.8.8.8', 'dns.google'])('rejects bootstrap %s before connecting', async (ip) => {
      vi.stubEnv('DSH_DOH_BOOTSTRAP_IP', ip)
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(connect).not.toHaveBeenCalled()
    })

    it('rechecks a redirected host after a successful fallback', async () => {
      lookup.mockResolvedValueOnce([synthetic]).mockResolvedValueOnce([synthetic, record('::1')])
      const first = serve
      serve = (req, res) => {
        if (req.url === '/start') res.writeHead(302, { location: '/next' }).end()
        else first(req, res)
      }
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(lookup).toHaveBeenCalledTimes(2)
      expect(connect).toHaveBeenCalledTimes(3)
    })

    it.each([1, 28])('accepts valid NODATA for type %i with a public sibling', async (empty) => {
      respond = (type, res) => {
        const answers = type === empty ? (type === 1 ? undefined : []) : [type === 1 ? a : aaaa]
        res.end(JSON.stringify(reply(type, answers)))
      }
      await expect(fetchPublicBytes(publicOptions)).resolves.toMatchObject({ resolvedIp: empty === 1 ? v6 : v4 })
      expect(connect).toHaveBeenCalledTimes(3)
    })

    it.each([
      { family: 'IPv4', terminal: a, zone: 'EXAMPLE.net.' },
      { family: 'IPv6', terminal: aaaa, zone: 'cdn.example.net.' },
    ])('pins an $family-only CNAME destination with SOA-backed NODATA in the other family', async ({ terminal, zone }) => {
      const cname = { ...alias, name: alias.data, data: 'cdn.example.net.' }
      respond = (type, res) => {
        const answers = [cname, alias]
        const response = type === terminal.type
          ? reply(type, [...answers, { ...terminal, name: cname.data }])
          : { ...reply(type, answers), Authority: [{ ...soa, name: zone }] }
        res.end(JSON.stringify(response))
      }
      const origin = await fetchPublicBytes(publicOptions)
      expect(origin.resolvedIp).toBe(terminal.data)
      expect(connect).toHaveBeenCalledTimes(3)
      expect(connect.mock.calls[2]?.[0]).toMatchObject({ hostname: terminal.data, servername: publicHost })
    })

    it('rejects two empty replies', async () => {
      respond = (type, res) => { res.end(JSON.stringify(reply(type, []))) }
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(2)
    })

    it('accepts exactly 16 KiB, 32 records and five unordered CNAME links', async () => {
      respond = (type, res) => {
        const answers = type === 1 ? chain(5) : Array.from({ length: 32 }, () => aaaa)
        res.end(JSON.stringify(reply(type, answers)).padEnd(16 * 1024))
      }
      await expect(fetchPublicBytes(publicOptions)).resolves.toMatchObject({ resolvedIp: v4 })
    })

    it.each([
      ['non-object', null], ['missing status', { Status: undefined }], ['failed status', { Status: 2 }], ['string status', { Status: '0' }],
      ['truncation', { TC: true }], ['missing TC', { TC: undefined }], ['missing question', { Question: undefined }],
      ['empty question', { Question: [] }], ['extra question', { Question: [a, a] }],
      ['wrong question name', { Question: [{ ...a, name: 'other.org' }] }], ['wrong question type', { Question: [aaaa] }],
      ['null answers', { Answer: null }], ['non-array', { Answer: {} }], ['malformed record', { Answer: [null] }],
      ['wrong family', { Answer: [aaaa] }], ['wrong address syntax', { Answer: [{ ...a, data: v6 }] }],
      ['extra record type', { Answer: [a, { ...a, type: 16 }] }], ['33 records', { Answer: Array.from({ length: 33 }, () => a) }],
      ['wrong owner', { Answer: [{ ...a, name: 'other.org' }] }], ['mixed owners', { Answer: [a, { ...a, name: 'other.org' }] }],
      ['CNAME self-reference', { Answer: [{ ...alias, data: publicHost }, a] }],
      ['CNAME loop at owner', { Answer: [alias, { ...alias, name: alias.data }, { ...a, name: alias.data }] }],
      ['CNAME cycle', { Answer: [alias, { ...alias, name: alias.data, data: publicHost }, a] }],
      ['CNAME conflict', { Answer: [alias, alias, { ...a, name: alias.data }] }],
      ['detached CNAME', { Answer: [a, { ...alias, name: 'other.org' }] }],
      ['private CNAME', { Answer: [{ ...alias, data: 'x.local' }, { ...a, name: 'x.local' }] }],
      ['CNAME without a terminal address or SOA', { Answer: [alias] }], ['wrong terminal owner', { Answer: [alias, a] }],
      ['addressless CNAME cycle with SOA', { Answer: [alias, { ...alias, name: alias.data, data: publicHost }], Authority: [soa] }],
      ['unrelated CNAME owner with SOA', { Answer: [{ ...alias, name: 'other.org' }], Authority: [soa] }],
      ['disconnected CNAME links with SOA', { Answer: [alias, { ...alias, name: 'other.org' }], Authority: [soa] }],
      ['SOA for the question zone only', { Answer: [{ ...alias, data: 'cdn.example.net' }], Authority: [soa] }],
      ['SOA matching only part of a DNS label', { Answer: [alias], Authority: [{ ...soa, name: 'ample.org' }] }],
      ['malformed SOA', { Answer: [alias], Authority: [{ ...soa, data: 'ns.example.org.' }] }],
      ['33 answer and authority records', { Answer: [alias], Authority: Array.from({ length: 32 }, () => soa) }],
      ['special address in authority', { Answer: [alias], Authority: [soa, { ...aaaa, data: '::1' }] }],
      ['six CNAME links', { Answer: chain(6) }],
      ['six CNAME links with SOA', { Answer: chain(6).slice(1), Authority: [{ ...soa, name: 'org.' }] }],
    ] satisfies [string, Record<string, unknown> | null][])('stops at the first invalid DNS response for %s', async (_label, patch) => {
      respond = (_type, res) => { res.end(JSON.stringify(patch === null ? null : { ...reply(1, [a]), ...patch })) }
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(1)
    })

    it.each([
      '10.0.0.1', '127.0.0.1', '169.254.169.254', '198.19.0.1', '0.0.0.0', '192.0.2.5', '::', '::1', 'fe80::1',
      'fc00::1', '2001:db8::1', '::ffff:8.8.8.8', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::a00:1',
      '2001:2::10', '2002:7f00:1::1', '2001:0:7f00:1::f7f7:f7f7', '2001:0:808:808::80ff:fffe',
    ])('rejects the entire answer set if it includes %s', async (data) => {
      const badType = isIP(data) === 4 ? 1 : 28
      respond = (type, res) => {
        const answers = [type === 1 ? a : aaaa]
        if (type === badType) answers.push({ name: publicHost, type, data })
        res.end(JSON.stringify(reply(type, answers)))
      }
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(badType === 1 ? 1 : 2)
    })

    it.each([201, 204, 301, 302, 307, 308, 403, 500])('never follows or accepts DoH HTTP %i', async (status) => {
      respond = (type, res) => {
        res.writeHead(status, { location: 'https://other.org/' }).end(JSON.stringify(reply(type, [a])))
      }
      await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(1)
    })

    it.each(['status', 'parse', 'declared size', 'stream size', 'dropped socket', 'encoding'])(
      'never pins a public A after AAAA failure (%s)', async (failure) => {
        respond = (type, res) => {
          if (type === 1) {
            res.end(JSON.stringify(reply(type, [a])))
            return
          }
          const empty = reply(type, [])
          switch (failure) {
            case 'status': res.end(JSON.stringify({ ...empty, Status: 3 })); break
            case 'parse': res.end('{'); break
            case 'declared size': res.writeHead(200, { 'content-length': 16385 }).flushHeaders(); break
            case 'stream size': res.write(JSON.stringify(empty).padEnd(16384)); res.write(' '); break
            case 'dropped socket': res.destroy(); break
            case 'encoding': res.writeHead(200, { 'content-encoding': 'gzip' }).end(JSON.stringify(empty)); break
          }
        }
        await expect(fetchPublicBytes(publicOptions)).rejects.toMatchObject(fakeIp)
        expect(connect).toHaveBeenCalledTimes(2)
      },
    )

    it('redacts a refused port 443 and never retries', async () => {
      connect.mockImplementationOnce(() => { throw new Error('connect ECONNREFUSED 1.1.1.1:443') })
      const result = fetchPublicBytes(publicOptions)
      await expect(result).rejects.toMatchObject(fakeIp)
      await expect(result).rejects.not.toHaveProperty('cause')
      expect(connect).toHaveBeenCalledTimes(1)
    })

    it('fails closed when the shared deadline expires waiting for AAAA', async () => {
      respond = (type, res) => {
        if (type === 1) res.end(JSON.stringify(reply(type, [a])))
        else res.write('{')
      }
      await expect(fetchPublicBytes({ ...publicOptions, timeoutMs: 250 })).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(2)
      expect(connect.mock.calls[1]?.[0].signal?.aborted).toBe(true)
    })

    it('blocks an unresponsive resolver before headers without retrying', async () => {
      respond = () => {}
      await expect(fetchPublicBytes({ ...publicOptions, timeoutMs: 250 })).rejects.toMatchObject(fakeIp)
      expect(connect).toHaveBeenCalledTimes(1)
      expect(connect.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    })

    it('respects caller cancellation while waiting for DoH headers', async () => {
      const controller = new AbortController()
      respond = () => { controller.abort() }
      await expect(fetchPublicBytes({ ...publicOptions, signal: controller.signal })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
      expect(connect).toHaveBeenCalledTimes(1)
    })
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
    await expect(new HttpFetchProvider(limits).fetch({ url: options.url })).rejects.toMatchObject({
      code: 'WEB_FETCH_TOO_LARGE',
      message: 'response exceeds the maximum of 4 bytes',
    })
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
      .rejects.toMatchObject({
        code: 'WEB_FETCH_TOO_LARGE',
        message: 'response exceeds the maximum of 1 characters',
      })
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
