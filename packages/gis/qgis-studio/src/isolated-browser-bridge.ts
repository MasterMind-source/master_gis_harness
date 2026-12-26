/** Isolated Browser Bridge (Beta / 测试版). Only the Host can fetch documents or approve input. */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as http, type IncomingMessage } from 'node:http'
import { request as https } from 'node:https'
import { BlockList, isIPv4 } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { computerUseApproval, computerUseTarget } from './computer-use-protocol.ts'

type Failure = 'ISOLATED_BROWSER_UNAVAILABLE' | 'BROWSER_POLICY_DENIED' | 'INVALID_APPROVAL' | 'STALE_FRAME' | 'BUSY'

/** A path-free Host refusal. An unavailable browser must be discarded, including after uncertain input. */
export class IsolatedBrowserError extends Error {
  /** @param code - Stable failure category without URLs, Chromium diagnostics or input values. */
  constructor(readonly code: Failure) {
    super(code)
  }
}

function unavailable() {
  return new IsolatedBrowserError('ISOLATED_BROWSER_UNAVAILABLE')
}

function requirePolicy(ok: unknown): asserts ok {
  if (!ok) throw new IsolatedBrowserError('BROWSER_POLICY_DENIED')
}

const maxDocument = 2 * 1024 * 1024
const approvalLifetimeMs = 30000
const width = 1280
const height = 800
const localRoot = 'https://studio.invalid/pages/'
const identity = computerUseApproval.pick({ sessionId: true, leaseGeneration: true })
const optionsSchema = z.union([
  identity.extend({
    mode: z.literal('offline-local').optional(),
    pages: z.record(z.string().regex(/^[A-Za-z0-9_-]+\.html$/u), z.string().max(maxDocument)).optional(),
  }),
  identity.extend({
    mode: z.literal('authorized-network'), networkAuthorized: z.literal(true),
    allowedOrigins: z.array(z.string().min(1).max(2048)).min(1),
  }),
])
const action = z.union([computerUseTarget, z.strictObject({
  actionCategory: z.literal('navigate'), url: z.string().min(1).max(8192),
})])
const approval = computerUseApproval.omit({ ownerId: true, controllerInstanceId: true, projectId: true, desktopGeneration: true })
  .extend({ actionCategory: z.enum(['navigate', 'click', 'type', 'hotkey']) })

/** Trusted Host policy. Local pages are UTF-8 HTML keyed by filename under https://studio.invalid/pages/. */
export type IsolatedBrowserOptions = z.input<typeof optionsSchema>
/** Claims for one proposed target. Only an explicit Host decision may redeem them. */
export type BrowserApproval = z.output<typeof approval>
type Target = z.output<typeof action>
interface Audit {
  timestamp: number
  event: 'proposed' | 'rejected' | 'executed' | 'failed' | 'stopped'
  actionCategory: Target['actionCategory'] | null
}

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}

// Only public IPv4 destinations are supported. Include carrier NAT and cloud platform services.
const excluded = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) excluded.addSubnet(address, bits)

function publicAddress(address: string) {
  return isIPv4(address) && !excluded.check(address)
}

function parseUrl(raw: string, base?: URL) {
  requirePolicy(raw.length <= 8192 && !/[\s\\\p{Cc}]/u.test(raw))
  const url = URL.parse(raw, base)
  requirePolicy(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash)
  const host = url.hostname
  requirePolicy(isIPv4(host) ? publicAddress(host)
    : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host) && !/\.(?:localhost|local|internal)$/u.test(host))
  return url
}

function validateOptions(input: IsolatedBrowserOptions) {
  // The strict schemas admit no caller-supplied switches, sandbox overrides, environment or CDP endpoint.
  const result = optionsSchema.safeParse(input)
  requirePolicy(result.success)
  const options = result.data
  if (options.mode === 'authorized-network') {
    for (const origin of options.allowedOrigins) requirePolicy(parseUrl(origin).origin === origin)
  }
  return options
}

function destination(options: IsolatedBrowserOptions, raw: string, base?: URL) {
  const url = parseUrl(raw, base)
  if (options.mode === 'authorized-network') {
    requirePolicy(options.allowedOrigins.includes(url.origin))
  } else {
    requirePolicy(raw.startsWith(localRoot) && raw === url.href && Object.hasOwn(options.pages ?? {}, raw.slice(localRoot.length)))
  }
  return url
}

async function resolvePublic(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (isIPv4(host)) {
    requirePolicy(publicAddress(host))
    return host
  }
  // getaddrinfo cannot be cancelled. Drop late answers without holding the approval open.
  const cancelled = Promise.withResolvers<never>()
  const abort = () => { cancelled.reject(unavailable()) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const rows = await Promise.race([lookup(host, { all: true, family: 4 }), cancelled.promise])
    const first = rows[0]
    requirePolicy(first && rows.every(row => publicAddress(row.address)))
    return first.address
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

async function getDocument(url: URL, signal: AbortSignal, check: () => void) {
  const host = url.hostname
  check()
  const ip = await resolvePublic(host, signal)
  signal.throwIfAborted()
  check()
  // Pin the connection while preserving the original Host and TLS name. Never forward browser headers.
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = url.protocol === 'https:' ? https : http
    const req = request({
      hostname: ip, port: url.port || undefined, path: url.pathname + url.search,
      servername: isIPv4(host) ? '' : host, agent: false, signal,
      headers: { host: url.host, accept: 'text/html', 'accept-encoding': 'identity' },
    }, resolve)
    req.on('error', reject)
    req.end()
  })
}

async function load(options: IsolatedBrowserOptions, raw: string, signal: AbortSignal, check: () => void) {
  let url = destination(options, raw)
  if (options.mode !== 'authorized-network') {
    const html = options.pages?.[raw.slice(localRoot.length)]
    requirePolicy(html !== undefined && Buffer.byteLength(html) <= maxDocument)
    return { url: url.href, body: Buffer.from(html) }
  }
  for (let hop = 0; hop <= 5; hop++) {
    const response = await getDocument(url, signal, check)
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        requirePolicy(response.headers.location)
        url = destination(options, response.headers.location, url)
        continue
      }
      requirePolicy(response.statusCode === 200 && /^text\/html(?:;|$)/iu.test(response.headers['content-type'] ?? ''))
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of response) {
        requirePolicy(Buffer.isBuffer(chunk))
        length += chunk.length
        requirePolicy(length <= maxDocument)
        chunks.push(chunk)
      }
      return { url: url.href, body: Buffer.concat(chunks) }
    } finally {
      response.destroy()
    }
  }
  throw new IsolatedBrowserError('BROWSER_POLICY_DENIED')
}

function launchProcess() {
  if (process.platform !== 'linux') throw unavailable()
  // Chromium needs nested user namespaces for its own sandbox. Both modes keep the private network namespace.
  const args = [
    '--unshare-all', '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc',
    '--die-with-parent', '--cap-drop', 'ALL', '--clearenv', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind-try', '/etc/fonts', '/etc/fonts',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--tmpfs', '/work',
    '--perms', '0700', '--dir', '/work/runtime', '--chdir', '/work', '--remount-ro', '/',
  ]
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/work', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/work/runtime',
    XDG_CONFIG_HOME: '/work/config', XDG_CACHE_HOME: '/work/cache', XDG_DATA_HOME: '/work/data',
  }
  for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value)
  // Map only the child's stdin/stdout onto Chromium's NUL-delimited DevTools pipes after bwrap setup.
  args.push('--', '/bin/sh', '-c', 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', 'browser',
    '/usr/lib/chromium/chromium', '--headless', '--remote-debugging-pipe', '--user-data-dir=/work/profile',
    '--disk-cache-dir=/work/cache', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--disable-breakpad', '--password-store=basic', 'about:blank')
  return spawn('/usr/bin/bwrap', args, {
    cwd: '/', detached: true, env: { PATH: env.PATH, LANG: env.LANG }, stdio: ['pipe', 'pipe', 'ignore'],
  })
}

const packet = z.object({
  id: z.int().optional(), result: z.object({}).loose().optional(), error: z.unknown().optional(),
  sessionId: z.string().optional(), method: z.string().optional(), params: z.unknown().optional(),
})
const paused = z.object({
  requestId: z.string(), resourceType: z.string(), request: z.object({ url: z.string(), method: z.string() }),
})
const csp = "sandbox; default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"
type Document = Awaited<ReturnType<typeof load>>

/** Owns the detached bwrap group and a single target created through its private pipe. */
class BrowserPipe {
  private readonly child = launchProcess()
  private readonly lifetime = new AbortController()
  private readonly exited = Promise.withResolvers<void>()
  private readonly calls = new Map<number, PromiseWithResolvers<Record<string, unknown>>>()
  private sequence = 0
  private buffer = ''
  private session?: string
  private document?: { page: Document; delivery?: Promise<unknown> }
  private current = 'about:blank'
  private killFailed = false

  constructor(private readonly onStop: () => void) {
    const stop = () => { this.stop() }
    this.child.once('error', stop)
    this.child.once('exit', stop)
    this.child.once('close', () => {
      this.stop()
      this.exited.resolve()
    })
    this.child.stdin.on('error', stop)
    this.child.stdout.on('error', stop)
    this.child.stdout.on('end', stop)
    this.child.stdout.setEncoding('utf8').on('data', (data: string) => {
      try {
        this.buffer += data
        if (this.buffer.length > 16 * 1024 * 1024) throw unavailable()
        let end: number
        while ((end = this.buffer.indexOf('\0')) >= 0) {
          const message = packet.parse(JSON.parse(this.buffer.slice(0, end)))
          this.buffer = this.buffer.slice(end + 1)
          this.receive(message)
        }
      } catch (_error) {
        this.stop()
      }
    })
  }

  get signal() { return this.lifetime.signal }

  stop() {
    if (this.signal.aborted) return
    this.lifetime.abort(unavailable())
    this.onStop()
    for (const call of this.calls.values()) call.reject(unavailable())
    this.calls.clear()
    delete this.document
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    const pid = this.child.pid
    if (pid === undefined) return
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
        this.killFailed = true
        this.child.kill('SIGKILL')
      }
    }
  }

  async close() {
    this.stop()
    await this.exited.promise
    if (this.killFailed) throw unavailable()
  }

  async send(method: string, params: object = {}) {
    this.signal.throwIfAborted()
    const id = ++this.sequence
    const call = Promise.withResolvers<Record<string, unknown>>()
    this.calls.set(id, call)
    const timer = setTimeout(() => { this.stop() }, 10000)
    try {
      this.child.stdin.write(JSON.stringify({ id, method, params, sessionId: this.session }) + '\0')
      return await call.promise
    } finally {
      clearTimeout(timer)
      this.calls.delete(id)
    }
  }

  private receive(message: z.output<typeof packet>) {
    const { id, method, params, result, error } = message
    if (id !== undefined) {
      const call = this.calls.get(id)
      if (!call || !result || error !== undefined || message.sessionId !== this.session) throw unavailable()
      call.resolve(result)
      return
    }
    if (method === 'Target.detachedFromTarget' || method === 'Inspector.targetCrashed'
      || method === 'Inspector.detached' || method === 'Page.frameRequestedNavigation') throw unavailable()
    if (method === 'Page.frameNavigated') {
      const { frame } = z.object({ frame: z.object({ url: z.string() }) }).parse(params)
      if (frame.url !== this.current) throw unavailable()
    }
    if (method !== 'Fetch.requestPaused') return
    const { requestId, resourceType, request } = paused.parse(params)
    const pending = this.document
    // Chromium never continues a request onto a socket. Each document can be delivered exactly once.
    if (pending && !pending.delivery && message.sessionId === this.session && request.method === 'GET'
      && resourceType === 'Document' && request.url === pending.page.url) {
      pending.delivery = this.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body: pending.page.body.toString('base64'),
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Content-Security-Policy', value: csp },
          { name: 'Cache-Control', value: 'no-store' },
        ],
      }).catch(() => { this.stop() })
    } else {
      void this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => { this.stop() })
    }
  }

  async start() {
    const { targetId } = z.object({ targetId: z.string().min(1) }).parse(await this.send('Target.createTarget', { url: this.current }))
    const attached = await this.send('Target.attachToTarget', { targetId, flatten: true })
    this.session = z.string().min(1).parse(attached.sessionId)
    await this.send('Page.enable')
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await this.send('Emulation.setScriptExecutionDisabled', { value: true })
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
    await this.capture()
  }

  async capture() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
    if (typeof data !== 'string') throw unavailable()
    const png = Buffer.from(data, 'base64')
    if (png.length < 57 || png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452'
      || png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height
      || png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') throw unavailable()
    return { png, frameDigest: digest(png) }
  }

  async navigate(page: Document) {
    this.current = page.url
    this.document = { page }
    const pending = this.document
    const result = await this.send('Page.navigate', { url: page.url })
    const delivery = pending.delivery
    if (result.errorText || result.isDownload || !result.loaderId || !delivery) throw unavailable()
    await delivery
    delete this.document
    this.signal.throwIfAborted()
  }
}

const keys = {
  Escape: ['Escape', 27], Enter: ['Enter', 13], Tab: ['Tab', 9],
  Left: ['ArrowLeft', 37], Right: ['ArrowRight', 39], Up: ['ArrowUp', 38], Down: ['ArrowDown', 40],
} as const

/** One Host-owned L1_BWRAP lease. Start blank and require separate approval even for the first navigation. */
export class IsolatedBrowserBridge {
  private readonly audit: Audit[] = []
  private readonly pipe = new BrowserPipe(() => {
    this.discard()
    delete this.frame
    this.record('stopped')
  })

  private pending?: { claims: BrowserApproval; target: Target; timer: NodeJS.Timeout }
  private frame?: string
  private busy = false

  private constructor(private readonly options: IsolatedBrowserOptions) {}

  /** Create a fresh Linux Chromium profile. No alternative launcher or existing browser is accepted.
   * @param options - Host-authenticated lease and either in-memory pages or explicit public origin grants.
   * @returns A ready isolated browser. Startup failures reject with ISOLATED_BROWSER_UNAVAILABLE after teardown.
   */
  static async launch(options: IsolatedBrowserOptions): Promise<IsolatedBrowserBridge> {
    const policy = validateOptions(options)
    let bridge: IsolatedBrowserBridge | undefined
    try {
      bridge = new IsolatedBrowserBridge(policy)
      await bridge.pipe.start()
      bridge.pipe.signal.throwIfAborted()
      return bridge
    } catch (_error) {
      await bridge?.close()
      throw unavailable()
    }
  }

  private record(event: Audit['event'], actionCategory: Audit['actionCategory'] = null) {
    this.audit.push({ timestamp: Date.now(), actionCategory, event })
    if (this.audit.length > 256) this.audit.shift()
  }

  /** @returns A copy of recent outcomes without screenshots, claims, URLs, text or credentials. */
  getAuditLog(): Audit[] {
    return this.audit.map(row => ({ ...row }))
  }

  private ready() {
    this.pipe.signal.throwIfAborted()
    if (this.busy) throw new IsolatedBrowserError('BUSY')
  }

  private discard() {
    clearTimeout(this.pending?.timer)
    delete this.pending
  }

  /** @returns A complete 1280 × 800 PNG and SHA-256 digest for the next proposal. */
  async screenshot(): Promise<{ png: Buffer; frameDigest: string }> {
    this.ready()
    this.busy = true
    try {
      const frame = await this.pipe.capture()
      this.pipe.signal.throwIfAborted()
      this.frame = frame.frameDigest
      return frame
    } catch (_error) {
      await this.close()
      throw unavailable()
    } finally {
      this.busy = false
    }
  }

  /** Stage a strict copy of one target without sending it to the browser or network.
   * @param frameDigest - Digest supplied with the latest screenshot.
   * @param input - One click, literal text, navigation key or allowed document URL.
   * @returns Single-use claims for the authenticated Host approval dialog.
   */
  proposeAction(frameDigest: string, input: unknown): BrowserApproval {
    this.ready()
    if (this.pending && Date.now() < this.pending.claims.expiresAt) throw new IsolatedBrowserError('BUSY')
    this.discard()
    if (!this.frame || this.frame !== frameDigest) throw new IsolatedBrowserError('STALE_FRAME')
    const parsed = action.safeParse(input)
    requirePolicy(parsed.success)
    const target = parsed.data
    if (target.actionCategory === 'navigate') destination(this.options, target.url)
    if (target.actionCategory === 'click') requirePolicy(target.x < width && target.y < height)
    const { sessionId, leaseGeneration } = this.options
    const claims = {
      sessionId, leaseGeneration, frameDigest, actionCategory: target.actionCategory,
      targetSpecDigest: digest(JSON.stringify(target)), nonce: randomBytes(32).toString('hex'), expiresAt: Date.now() + approvalLifetimeMs,
    }
    const timer = setTimeout(() => {
      if (this.pending?.claims !== claims) return
      this.discard()
      this.record('rejected', claims.actionCategory)
    }, approvalLifetimeMs).unref()
    this.pending = { claims, target: Object.freeze(target), timer }
    this.record('proposed', target.actionCategory)
    return { ...claims }
  }

  private consume(input: unknown) {
    this.ready()
    const pending = this.pending
    this.discard()
    const parsed = approval.safeParse(input)
    if (!pending || !parsed.success || !isDeepStrictEqual(parsed.data, pending.claims) || Date.now() >= pending.claims.expiresAt) {
      this.record('rejected', pending?.target.actionCategory)
      throw new IsolatedBrowserError('INVALID_APPROVAL')
    }
    return pending
  }

  /** Discard one proposal without dispatching input.
   * @param claims - Complete claims presented for the Host decision.
   */
  rejectAction(claims: BrowserApproval): void {
    this.record('rejected', this.consume(claims).target.actionCategory)
  }

  /** Redeem a trusted Host approval once. Unknown execution outcomes permanently close this browser.
   * @param input - Complete claims from the approved proposal.
   * @returns Completion of the private input or document navigation.
   */
  async approveAction(input: BrowserApproval): Promise<void> {
    const { claims, target } = this.consume(input)
    this.busy = true
    const check = () => {
      this.pipe.signal.throwIfAborted()
      if (Date.now() >= claims.expiresAt) throw new IsolatedBrowserError('INVALID_APPROVAL')
    }
    const verify = async () => {
      if (this.frame !== claims.frameDigest || (await this.pipe.capture()).frameDigest !== claims.frameDigest) {
        throw new IsolatedBrowserError('STALE_FRAME')
      }
      check()
    }
    try {
      await verify()
      switch (target.actionCategory) {
        case 'navigate': {
          const signal = AbortSignal.any([this.pipe.signal, AbortSignal.timeout(15000)])
          const page = await load(this.options, target.url, signal, check)
          await verify()
          await this.pipe.navigate(page)
          break
        }
        case 'click': {
          const mouse = { x: target.x, y: target.y, button: 'left', clickCount: 1 }
          await this.pipe.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })
          await this.pipe.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
          break
        }
        case 'type':
          await this.pipe.send('Input.insertText', { text: target.text })
          break
        case 'hotkey': {
          const [key, windowsVirtualKeyCode] = keys[target.key]
          const event = { key, code: key, windowsVirtualKeyCode }
          await this.pipe.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event })
          await this.pipe.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
          break
        }
      }
      this.pipe.signal.throwIfAborted()
      this.record('executed', target.actionCategory)
    } catch (error) {
      this.record('failed', target.actionCategory)
      if (error instanceof IsolatedBrowserError && error.code !== 'ISOLATED_BROWSER_UNAVAILABLE') throw error
      await this.close()
      throw unavailable()
    } finally {
      delete this.frame
      this.busy = false
    }
  }

  /** Revoke approvals synchronously and abort all requests.
   * @returns Settlement after the detached bwrap process group is stopped and its pipes close.
   */
  emergencyStop(): Promise<void> {
    return this.pipe.close()
  }

  /** @returns The same irreversible shutdown guarantee as emergencyStop, including on repeated calls. */
  close(): Promise<void> {
    return this.emergencyStop()
  }
}
