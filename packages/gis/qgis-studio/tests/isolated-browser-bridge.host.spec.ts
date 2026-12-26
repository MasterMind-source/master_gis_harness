/** Drive the Host over Chromium's framed pipe without a browser installation or network access. */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IsolatedBrowserBridge, type IsolatedBrowserOptions } from '../src/isolated-browser-bridge.ts'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(), lookup: vi.fn(), request: vi.fn(), kill: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }))
vi.mock('node:http', () => ({ request: mocks.request }))
vi.mock('node:https', () => ({ request: mocks.request }))

const lease = { sessionId: 'private-session', leaseGeneration: 7 }
const local = { ...lease, pages: { 'map.html': '<input placeholder="map">' } }
const localUrl = 'https://studio.invalid/pages/map.html'
const network = {
  ...lease, mode: 'authorized-network', networkAuthorized: true,
  allowedOrigins: ['https://maps.example', 'https://tiles.example:8443'],
} satisfies IsolatedBrowserOptions
const url = 'https://maps.example/start?token=hidden'
const secret = 'test-password-987'
const type = { actionCategory: 'type', text: secret }
const navigate = (value: string) => ({ actionCategory: 'navigate', url: value })
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const pid = 812345

function png(color: number) {
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.alloc(12 + data.length)
    bytes.writeUInt32BE(data.length)
    bytes.write(name, 4)
    data.copy(bytes, 8)
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
    return bytes
  }
  const rows = Buffer.alloc(800 * (1280 * 3 + 1), color)
  for (let i = 0; i < rows.length; i += 1280 * 3 + 1) rows[i] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.from('00000500000003200802000000', 'hex')),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ])
}

const original = png(0)
interface Command {
  id: number
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

class Chromium extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly pid = pid
  readonly commands: Command[] = []
  image = original
  block = ''
  fail = ''
  waitForClose = false

  constructor() {
    super()
    this.stdin.setEncoding('utf8').on('data', (data: string) => {
      const command = JSON.parse(data.slice(0, -1)) as Command
      this.commands.push(command)
      queueMicrotask(() => { this.answer(command) })
    })
  }

  event(method: string, params: object) {
    this.stdout.write(JSON.stringify({ method, params, sessionId: 'private' }) + '\0')
  }

  paused(value: string, resourceType = 'Document') {
    this.event('Fetch.requestPaused', { requestId: 'request', resourceType, request: { method: 'GET', url: value } })
  }

  private answer({ id, method, params, sessionId }: Command) {
    if (method === this.block || this.stdout.destroyed) return
    let result: object = {}
    if (method === 'Target.createTarget') result = { targetId: 'new-target' }
    if (method === 'Target.attachToTarget') result = { sessionId: 'private' }
    if (method === 'Page.captureScreenshot') result = { data: this.image.toString('base64') }
    if (method === 'Page.navigate') {
      this.paused(String(params.url))
      this.event('Page.frameNavigated', { frame: { url: params.url } })
      result = { loaderId: 'load' }
    }
    const response = method === this.fail ? { error: { message: secret } } : { result }
    const reply = JSON.stringify({ id, sessionId, ...response }) + '\0'
    this.stdout.write(reply.slice(0, 5))
    this.stdout.write(reply.slice(5))
  }

  sent(method: string) {
    return this.commands.filter(command => command.method === method).map(command => command.params)
  }
}

let child: Chromium
let browser: IsolatedBrowserBridge | undefined

beforeEach(() => {
  child = new Chromium()
  mocks.spawn.mockReturnValue(child)
  mocks.lookup.mockResolvedValue([{ address: '93.184.216.34' }])
  mocks.kill.mockImplementation(() => {
    if (!child.waitForClose) queueMicrotask(() => { child.emit('close') })
    return true
  })
  vi.spyOn(process, 'kill').mockImplementation(mocks.kill)
})

afterEach(async () => {
  await browser?.close()
  browser = undefined
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

async function open(options: IsolatedBrowserOptions = local) {
  browser = await IsolatedBrowserBridge.launch(options)
  return browser
}

async function propose(b: IsolatedBrowserBridge, target: unknown = type) {
  return b.proposeAction((await b.screenshot()).frameDigest, target)
}

function respond(statusCode: number, location?: string, body = '<p>map</p>') {
  mocks.request.mockImplementationOnce((_options: RequestOptions, accept: (response: Readable) => void) => {
    const response = Object.assign(Readable.from([Buffer.from(body)]), {
      statusCode, headers: { location, 'content-type': 'text/html', 'set-cookie': secret },
    })
    return Object.assign(new EventEmitter(), { end: () => { accept(response) } })
  })
}

const denied = { code: 'BROWSER_POLICY_DENIED' }
const unavailable = { code: 'ISOLATED_BROWSER_UNAVAILABLE' }
const invalid = { code: 'INVALID_APPROVAL' }

describe('L1_BWRAP launch and private transport', () => {
  it('uses only bwrap, empty host state, private tmpfs and the Chromium sandbox in both modes', async () => {
    for (const policy of [local, network]) {
      child = new Chromium()
      mocks.spawn.mockReturnValue(child)
      const b = await open(policy)
      const [executable, args, settings] = mocks.spawn.mock.lastCall as [string, string[], object]
      expect(executable).toBe('/usr/bin/bwrap')
      expect(settings).toEqual({ detached: true, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } })
      expect(args).toEqual(expect.arrayContaining([
        '--clearenv', '--unshare-all', '--unshare-user', '--unshare-net', '--unshare-ipc', '--unshare-pid',
        '--die-with-parent', '--cap-drop', 'ALL', '--remount-ro', '--headless', '--remote-debugging-pipe',
        '--user-data-dir=/work/profile', '--disk-cache-dir=/work/cache', '/usr/lib/chromium/chromium',
      ]))
      expect(args.join(' ')).toContain('--tmpfs /tmp --tmpfs /work')
      expect(args.join(' ')).toContain('--setenv HOME /work')
      expect(args.join(' ')).not.toMatch(/--no-sandbox|--disable-setuid-sandbox|--disable-userns|--remote-debugging-port|--share-net/u)
      expect(args.join(' ')).not.toMatch(/DISPLAY|WAYLAND|DBUS|COOKIE|TOKEN|KEY|\/home\/|\/run\/user|--bind /u)
      expect(child.commands[0]?.method).toBe('Target.createTarget')
      expect(child.sent('Target.attachToTarget')).toEqual([{ targetId: 'new-target', flatten: true }])
      expect(child.sent('Emulation.setScriptExecutionDisabled')).toEqual([{ value: true }])
      expect(child.sent('Fetch.enable')).toHaveLength(1)
      expect(mocks.request).not.toHaveBeenCalled()
      await b.close()
    }
  })

  it.each([
    { args: ['--no-sandbox'] }, { args: ['--disable-setuid-sandbox'] }, { sandbox: false },
    { chromiumArgs: ['--remote-debugging-port=9222'] }, { cdpEndpoint: 'http://localhost:9222' },
    { userDataDir: '/home/user' }, { executablePath: '/bin/sh' }, { env: { DISPLAY: ':0' } },
  ])('rejects caller overrides before spawn %j', async (extra) => {
    await expect(open({ ...lease, ...extra })).rejects.toMatchObject(denied)
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it.each(['missing', 'userns', 'chromium', 'invalid-png'])('fails closed without retry on %s', async (failure) => {
    if (failure === 'missing') mocks.spawn.mockImplementationOnce(() => { throw new Error('ENOENT') })
    if (failure === 'userns') queueMicrotask(() => { child.emit('exit', 1) })
    if (failure === 'chromium') child.fail = 'Target.createTarget'
    if (failure === 'invalid-png') child.image = Buffer.from('oops')
    await expect(open()).rejects.toMatchObject(unavailable)
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    if (failure !== 'missing') expect(mocks.kill).toHaveBeenCalledWith(-pid, 'SIGKILL')
  })

  it('bounds the initial handshake and awaits group shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      child.block = 'Target.createTarget'
      const result = expect(open()).rejects.toMatchObject(unavailable)
      await vi.advanceTimersByTimeAsync(10000)
      await result
      expect(mocks.kill).toHaveBeenCalledWith(-pid, 'SIGKILL')
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects malformed control messages and permanently fences a crashed lease', async () => {
    const b = await open()
    child.stdout.write('not JSON\0')
    await expect(b.screenshot()).rejects.toMatchObject(unavailable)
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(-pid, 'SIGKILL')
  })
})

describe('document authorization', () => {
  it('serves a copied local document once and blocks subsequent requests and subresources', async () => {
    const options = structuredClone(local)
    const b = await open(options)
    options.pages['map.html'] = secret
    const claims = await propose(b, navigate(localUrl))
    expect(child.sent('Page.navigate')).toEqual([])
    await b.approveAction(claims)
    expect(child.sent('Page.navigate')).toEqual([{ url: localUrl }])
    const delivered = child.sent('Fetch.fulfillRequest')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.body).toBe(Buffer.from(local.pages['map.html']).toString('base64'))
    expect(JSON.stringify(delivered)).toContain("default-src 'none'")
    child.paused(localUrl)
    child.paused(url, 'Image')
    expect(child.sent('Fetch.failRequest')).toHaveLength(2)
    expect(child.sent('Fetch.continueRequest')).toHaveLength(0)
    expect(mocks.lookup).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    url, 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,secret', 'chrome://settings',
    'https://studio.invalid/other.html', 'https://studio.invalid/pages/../pages/map.html',
    localUrl + '?leak=1', localUrl + '/%2e%2e/other.html', 'https://studio.invalid/pages/unknown.html',
  ])('denies offline navigation to %s', async (value) => {
    const b = await open()
    await expect(propose(b, navigate(value))).rejects.toMatchObject(denied)
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each([
    { networkAuthorized: false }, { networkAuthorized: undefined }, { allowedOrigins: [] },
    { allowedOrigins: ['https://*.example'] }, { allowedOrigins: ['https://maps.example/path'] },
    { allowedOrigins: ['https://user:pw@maps.example'] }, { allowedOrigins: ['file:///'] },
    { allowedOrigins: ['https://localhost'] }, { allowedOrigins: ['http://127.1'] },
    { allowedOrigins: ['http://2130706433'] }, { allowedOrigins: ['http://0x7f000001'] },
    { allowedOrigins: ['http://[::1]'] }, { allowedOrigins: ['http://[::ffff:7f00:1]'] },
    { allowedOrigins: ['http://169.254.169.254'] }, { allowedOrigins: ['http://168.63.129.16'] },
    { allowedOrigins: ['http://100.100.100.200'] }, { allowedOrigins: ['http://10.0.0.8'] },
  ])('refuses invalid network grants %j', async (extra) => {
    await expect(open({ ...network, ...extra } as IsolatedBrowserOptions)).rejects.toMatchObject(denied)
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('pins public addresses on every hop, preserving origin and omitting credentials and response cookies', async () => {
    respond(302, '/second')
    respond(307, 'https://tiles.example:8443/end')
    respond(200)
    const b = await open(network)
    const token = await propose(b, navigate(url))
    expect(mocks.lookup).not.toHaveBeenCalled()
    await b.approveAction(token)
    expect(mocks.lookup).toHaveBeenCalledTimes(3)
    expect(mocks.request).toHaveBeenCalledTimes(3)
    expect(mocks.request.mock.calls[2]?.[0]).toMatchObject({
      hostname: '93.184.216.34', servername: 'tiles.example', port: '8443', path: '/end', agent: false,
      headers: { host: 'tiles.example:8443', accept: 'text/html', 'accept-encoding': 'identity' },
    })
    expect(child.sent('Page.navigate')).toEqual([{ url: 'https://tiles.example:8443/end' }])
    expect(JSON.stringify(child.commands)).not.toContain(secret)
    expect(JSON.stringify(b.getAuditLog())).not.toMatch(/hidden|example|token/u)
  })

  it.each([
    'https://maps.example.evil.org/', 'https://maps.example:8443/', 'http://maps.example/',
    'https://user:pass@maps.example/', 'file:///home/user', 'data:text/html,x', 'chrome://version',
    'javascript:alert(1)', 'http://169.254.169.254/', 'https://127.0.0.1/',
  ])('checks the initial URL and intermediate redirect to %s before any connection to it', async (value) => {
    const b = await open(network)
    await expect(propose(b, navigate(value))).rejects.toMatchObject(denied)
    respond(301, '/second')
    respond(303, value)
    await expect(b.approveAction(await propose(b, navigate(url)))).rejects.toMatchObject(denied)
    expect(mocks.request).toHaveBeenCalledTimes(2)
    expect(child.sent('Page.navigate')).toHaveLength(0)
  })

  it.each(['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254', '::1', '0.0.0.0'])(
    'rejects mixed DNS answers and same-origin rebinding to %s', async (address) => {
      const b = await open(network)
      mocks.lookup.mockResolvedValueOnce([{ address: '93.184.216.34' }])
        .mockResolvedValueOnce([{ address: '93.184.216.34' }, { address }])
      respond(308, '/next')
      await expect(b.approveAction(await propose(b, navigate(url)))).rejects.toMatchObject(denied)
      expect(mocks.request).toHaveBeenCalledTimes(1)
    },
  )

  it('bounds redirect loops without delivering an intermediate page', async () => {
    const b = await open(network)
    for (let i = 0; i < 6; i++) respond(302, url)
    await expect(b.approveAction(await propose(b, navigate(url)))).rejects.toMatchObject(denied)
    expect(mocks.request).toHaveBeenCalledTimes(6)
    expect(child.sent('Fetch.fulfillRequest')).toEqual([])
  })

  it('requires a successful delivery acknowledgement even after navigation has returned', async () => {
    const b = await open()
    child.fail = 'Fetch.fulfillRequest'
    await expect(b.approveAction(await propose(b, navigate(localUrl)))).rejects.toMatchObject(unavailable)
    expect(b.getAuditLog().some(row => row.event === 'executed')).toBe(false)
    expect(mocks.kill).toHaveBeenCalledWith(-pid, 'SIGKILL')
  })

  it('refuses an unsolicited renderer navigation even to an allowed origin', async () => {
    const b = await open(network)
    const token = await propose(b)
    child.event('Page.frameRequestedNavigation', { url })
    await expect(b.approveAction(token)).rejects.toMatchObject(unavailable)
    expect(mocks.lookup).not.toHaveBeenCalled()
    expect(child.sent('Input.insertText')).toEqual([])
  })

  it('rejects an oversized public document before Chromium receives any bytes', async () => {
    const b = await open(network)
    respond(200, undefined, 'a'.repeat(2 * 1024 * 1024 + 1))
    await expect(b.approveAction(await propose(b, navigate(url)))).rejects.toMatchObject(denied)
    expect(child.sent('Page.navigate')).toEqual([])
  })
})

describe('single-use Host decisions and shutdown', () => {
  it('binds the PNG and target bytes, keeps input immutable and audits only category, time and outcome', async () => {
    const b = await open()
    const { frameDigest, png: bytes } = await b.screenshot()
    expect(bytes).toEqual(original)
    expect(frameDigest).toBe(sha(original))
    const input = { ...type }
    const token = b.proposeAction(frameDigest, input)
    expect(token).toMatchObject({ ...lease, frameDigest, targetSpecDigest: sha(JSON.stringify(input)), actionCategory: 'type' })
    expect(token.nonce).toMatch(/^[a-f0-9]{64}$/u)
    expect(token.expiresAt).toBeGreaterThan(Date.now())
    input.text = 'replacement'
    expect(child.sent('Input.insertText')).toEqual([])
    await b.approveAction(token)
    await expect(b.approveAction(token)).rejects.toMatchObject(invalid)
    expect(child.sent('Input.insertText')).toEqual([{ text: secret }])
    expect(b.getAuditLog().map(row => row.event)).toEqual(['proposed', 'executed', 'rejected'])
    for (const row of b.getAuditLog()) expect(Object.keys(row).sort()).toEqual(['actionCategory', 'event', 'timestamp'])
    expect(JSON.stringify(b.getAuditLog())).not.toContain(secret)
    expect(() => b.proposeAction(frameDigest, type)).toThrow('STALE_FRAME')
  })

  it.each([
    { sessionId: 'other' }, { leaseGeneration: 8 }, { frameDigest: 'f'.repeat(64) }, { actionCategory: 'navigate' },
    { targetSpecDigest: 'a'.repeat(64) }, { nonce: 'b'.repeat(64) }, { expiresAt: 1 }, { text: 'different' },
  ] as const)('consumes and denies tampered claims %j', async (change) => {
    const b = await open()
    const token = await propose(b)
    await expect(b.approveAction({ ...token, ...change })).rejects.toMatchObject(invalid)
    await expect(b.approveAction(token)).rejects.toMatchObject(invalid)
    expect(child.sent('Input.insertText')).toEqual([])
  })

  it('rejects expired, explicitly declined and superseded approvals', async () => {
    const b = await open()
    const first = await propose(b)
    b.rejectAction(first)
    await expect(b.approveAction(first)).rejects.toMatchObject(invalid)
    const next = await propose(b)
    expect(next.nonce).not.toEqual(first.nonce)
    vi.spyOn(Date, 'now').mockReturnValue(next.expiresAt)
    await expect(b.approveAction(next)).rejects.toMatchObject(invalid)
    expect(child.sent('Input.insertText')).toEqual([])
  })

  it('recaptures live pixels and refuses to act on a changed page', async () => {
    const b = await open()
    const token = await propose(b)
    child.image = png(1)
    await expect(b.approveAction(token)).rejects.toMatchObject({ code: 'STALE_FRAME' })
    expect(child.sent('Input.insertText')).toHaveLength(0)
    await expect(b.approveAction(token)).rejects.toMatchObject(invalid)
  })

  it('serializes decisions and dispatches one mouse pair or one restricted key pair', async () => {
    const b = await open()
    const click = { actionCategory: 'click', x: 1279, y: 799 }
    const token = await propose(b, click)
    expect(() => b.proposeAction(token.frameDigest, type)).toThrow('BUSY')
    const execution = b.approveAction(token)
    await expect(b.approveAction(token)).rejects.toMatchObject({ code: 'BUSY' })
    await execution
    expect(child.sent('Input.dispatchMouseEvent').map(row => row.type)).toEqual(['mousePressed', 'mouseReleased'])
    await b.approveAction(await propose(b, { actionCategory: 'hotkey', key: 'Left' }))
    expect(child.sent('Input.dispatchKeyEvent')).toMatchObject([
      { key: 'ArrowLeft', type: 'rawKeyDown' }, { key: 'ArrowLeft', type: 'keyUp' },
    ])
  })

  it.each([
    { actionCategory: 'hotkey', key: 'Ctrl+L' }, { actionCategory: 'script', text: 'alert(1)' },
    { actionCategory: 'type', text: 'foo\nbar' }, { actionCategory: 'type', text: 'x'.repeat(513) },
    { actionCategory: 'click', x: 1280, y: 0 }, { actionCategory: 'click', x: 0, y: 800 },
    { actionCategory: 'click', x: 1, y: 2, button: 'right' },
  ])('refuses unsupported action %#', async (input) => {
    const b = await open()
    await expect(propose(b, input)).rejects.toMatchObject(denied)
    expect(child.commands.some(command => command.method.startsWith('Input.'))).toBe(false)
  })

  it('stops on uncertain input without logging raw Chromium errors', async () => {
    const b = await open()
    child.fail = 'Input.insertText'
    await expect(b.approveAction(await propose(b))).rejects.toMatchObject(unavailable)
    expect(mocks.kill).toHaveBeenCalledWith(-pid, 'SIGKILL')
    expect(JSON.stringify(b.getAuditLog())).not.toContain(secret)
    await expect(b.screenshot()).rejects.toMatchObject(unavailable)
  })

  it('revokes before a pending capture completes and waits for child close on both shutdown paths', async () => {
    const b = await open()
    const token = await propose(b)
    child.waitForClose = true
    child.block = 'Page.captureScreenshot'
    const execution = expect(b.approveAction(token)).rejects.toMatchObject(unavailable)
    const closed = vi.fn()
    const stopped = Promise.all([b.emergencyStop(), b.close()]).then(closed)
    await expect(b.approveAction(token)).rejects.toMatchObject(unavailable)
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(-pid, 'SIGKILL')
    expect(closed).not.toHaveBeenCalled()
    child.emit('close')
    await Promise.all([execution, stopped])
    expect(closed).toHaveBeenCalledOnce()
    expect(child.sent('Input.insertText')).toHaveLength(0)
  })

  it('never connects after a stop during resolution', async () => {
    const b = await open(network)
    const waiting = Promise.withResolvers<undefined>()
    const dns = Promise.withResolvers<{ address: string }[]>()
    mocks.lookup.mockImplementationOnce(() => {
      waiting.resolve(undefined)
      return dns.promise
    })
    const execution = expect(b.approveAction(await propose(b, navigate(url)))).rejects.toMatchObject(unavailable)
    await waiting.promise
    await b.close()
    await execution
    dns.resolve([{ address: '93.184.216.34' }])
    expect(mocks.request).not.toHaveBeenCalled()
  })
})
