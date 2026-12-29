/** One listener and one global concurrency limit for every live DSH session. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { record, Refusal, units } from './common.ts'
import { requireCredential } from './credentials.ts'
import { Ledger, type Rate, type RequestMetadata, type SearchFailure } from './ledger.ts'
import { MissingSearchCount, relay, searchForTools } from './messages.ts'
import { resolveVisionModelRate, webSearchPolicy, type RequestRate, type WebSearch } from './pricing.ts'
import { upstream } from './transport.ts'

type Session = { deadline?: number; instance: string; digest: Buffer; lifetime: AbortController; calls: Set<Promise<void>> }
type Options = {
  rates: Record<string, Rate>
  /** Limit image blocks to these explicitly priced models. Omission denies every image. */
  visionModels?: readonly string[]
  /** Only this model may invoke the native search tool. Omission disables server search. */
  webSearch?: WebSearch
  concurrency: number
  credential: (model: string) => Promise<string | undefined>
  transport?: (...args: [...Parameters<typeof upstream>, metadata: RequestMetadata & { readonly requestId: string }])
  => ReturnType<typeof upstream>
}

function digest(value: string) { return createHash('sha256').update(value).digest() }
const identifier = /^[a-zA-Z0-9_-]{1,128}$/u

function contentOf(value: unknown): unknown[] {
  return value && typeof value === 'object' && 'content' in value && Array.isArray(value.content) ? value.content : []
}

function imageUsage(messages: unknown[]) {
  let hasImage = false
  let inlineImageCount = 0
  let inlineImageBytes = 0
  function count(block: unknown) {
    if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'image') return
    hasImage = true
    if (!('source' in block)) return
    const { source } = block
    if (!source || typeof source !== 'object' || !('type' in source) || source.type !== 'base64'
      || !('data' in source) || typeof source.data !== 'string' || source.data.length === 0) return
    inlineImageCount++
    inlineImageBytes += Buffer.byteLength(source.data)
  }
  for (const message of messages) {
    for (const block of contentOf(message)) {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'tool_result') {
        for (const result of contentOf(block)) count(result)
      } else count(block)
    }
  }
  return { hasImage, inlineImageCount, inlineImageBytes }
}

function sessionIdOf(req: IncomingMessage, session: Session) {
  if (session.deadline !== undefined || req.headersDistinct['x-deepseek-harness-compact']) return null
  const ids = req.headersDistinct['x-deepseek-harness-session-id']
  if (!ids) return null
  const [id] = ids
  if (ids.length !== 1 || !id || !identifier.test(id)) throw new Refusal('INVALID_SESSION_ID')
  return id
}

async function parse(req: IncomingMessage, rates: Options['rates'], visionRates: ReadonlyMap<string, Rate>, webSearch?: WebSearch) {
  if (req.method !== 'POST' || req.url !== '/v1/messages') throw new Refusal('ROUTE', 404)
  const ids = [...req.headersDistinct['x-deepseek-harness-request-id'] ?? [], ...req.headersDistinct['x-request-id'] ?? []]
  const requestId = ids[0]
  if (ids.length !== 1 || !requestId || !identifier.test(requestId)) throw new Refusal('REQUEST_ID_REQUIRED')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) throw new Refusal('INVALID_MESSAGE')
    size += chunk.length
    if (size > 32 * 1024 * 1024) throw new Refusal('REQUEST_SIZE', 413)
    chunks.push(chunk)
  }
  const payload = record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  const model = payload.model
  if (typeof model !== 'string' || !Object.hasOwn(rates, model) || !Array.isArray(payload.messages)
    || (payload.stream !== undefined && typeof payload.stream !== 'boolean')) throw new Refusal('INVALID_MESSAGE')
  const configuredRate = rates[model]
  if (!configuredRate) throw new Refusal('INVALID_MESSAGE')
  const messages: unknown[] = payload.messages
  const { hasImage, ...images } = imageUsage([...messages, { content: payload.system }])
  const tokenRate = hasImage ? visionRates.get(model) : configuredRate
  if (!tokenRate) throw new Refusal('VISION_MODEL_REQUIRED')
  const search = searchForTools(payload.tools, model, webSearch)
  const rate: RequestRate = search ? { ...tokenRate, search } : tokenRate
  if (units(payload.max_tokens, 1) > rate.context) throw new Refusal('CONTEXT_EXCEEDED')
  const beta = req.headers['anthropic-beta'] === 'mid-conversation-tool-changes-2026-07-01'
  return { requestId, model, rate, stream: payload.stream === true, body: JSON.stringify(payload), beta, images }
}

function searchFailure(error: unknown, source: IncomingMessage | undefined, rate: RequestRate): SearchFailure {
  const httpStatus = source?.statusCode
  const stage = source ? 'response' : 'transport'
  const code = error instanceof Refusal ? error.code : undefined
  let errorClass: SearchFailure['errorClass'] = 'unclassified'
  if (httpStatus === 401 || httpStatus === 403 || code === 'UNEXPECTED_SEARCH_USAGE') errorClass = 'unauthorized'
  else if (code === 'SEARCH_LIMIT_EXCEEDED') errorClass = 'over-limit'
  else if (code === 'SEARCH_MODEL_MISMATCH') errorClass = 'mismatch'
  else if (error instanceof MissingSearchCount) {
    errorClass = error.usage.prompt + error.usage.completion <= rate.context ? 'missing-count' : 'over-limit'
  }
  return { stage, httpStatus, errorClass }
}

/** Start on an OS-assigned local port. Revoke per-session credentials before disposing the ledger.
 * @param ledger - Exclusive host writer shared by all sessions.
 * @param options - Trusted operator policy. Each approved vision model must have a tariff before the listener starts.
 * @returns Issuer and shutdown handle. A positive lifetime in milliseconds selects a single-use grant instead of a DSH session.
 */
export async function listen(ledger: Ledger, options: Options): Promise<{
  url: string
  issue: (instance: string, onceForMs?: number) => { token: string; revoke: () => Promise<void> }
  close: () => Promise<void>
}> {
  const sessions = new Set<Session>()
  const limit = units(options.concurrency, 1)
  const webSearch = options.webSearch === undefined ? undefined : webSearchPolicy(options.webSearch, options.rates)
  const visionRates = new Map((options.visionModels ?? []).map(model =>
    [model, resolveVisionModelRate(model, options.rates)] as const))
  let active = 0
  async function handle(session: Session, req: IncomingMessage, res: ServerResponse) {
    const call = await parse(req, options.rates, visionRates, webSearch)
    if (res.destroyed || session.lifetime.signal.aborted) return
    const { requestId, rate, model } = call
    res.setHeader('x-request-id', requestId)
    const metadata = Object.freeze({ requestId, sessionId: sessionIdOf(req, session), ...call.images })
    const abort = new AbortController()
    res.once('close', () => { abort.abort() })
    const signal = AbortSignal.any([session.lifetime.signal, abort.signal, AbortSignal.timeout(600_000)])
    const secret = await requireCredential(options.credential, model)
    signal.throwIfAborted()
    ledger.reserve(requestId, session.instance, model, rate, metadata)
    let source: IncomingMessage | undefined
    try {
      let reply
      try {
        source = await (options.transport ?? upstream)(call.body, secret, signal, call.beta, metadata)
        reply = await relay(source, res, secret, call.stream, signal, rate.search)
      } catch (error) {
        const unexpected = error instanceof Refusal && error.code === 'UNEXPECTED_SEARCH_USAGE'
        if (rate.search || unexpected) {
          ledger.finish(requestId, rate, searchFailure(error, source, rate))
          throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
        }
        ledger.finish(requestId, rate)
        if (source?.statusCode === 401 || source?.statusCode === 403) throw new Refusal('AUTH', source.statusCode)
        throw new Refusal('UPSTREAM_UNKNOWN', 502)
      }
      ledger.finish(requestId, rate, reply.usage)
      res.end(reply.tail)
    } finally {
      source?.destroy()
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Connection', 'close')
    res.setHeader('Content-Type', 'application/json')
    function refuse(error: unknown) {
      if (res.headersSent || res.destroyed) {
        res.destroy()
        return
      }
      const failure = error instanceof Refusal ? error : error instanceof SyntaxError
        ? new Refusal('INVALID_JSON') : new Refusal('SERVICE_UNAVAILABLE', 503)
      res.writeHead(failure.status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: failure.code }))
    }
    const auth = digest(req.headers.authorization ?? '')
    const session = [...sessions].find(item => timingSafeEqual(item.digest, auth))
    if (!session || req.headersDistinct.authorization?.length !== 1
      || (session.deadline !== undefined && performance.now() >= session.deadline)) {
      refuse(new Refusal('UNAUTHORIZED', 401))
      return
    }
    if (active >= limit) {
      refuse(new Refusal('CONCURRENCY', 429))
      return
    }
    // Consume the grant before any asynchronous parsing. Keep it revocable during transport.
    if (session.deadline !== undefined) session.deadline = 0
    active++
    const cancel = () => { if (!req.complete) req.destroy() }
    session.lifetime.signal.addEventListener('abort', cancel, { once: true })
    const task = handle(session, req, res).catch(refuse).finally(() => {
      session.lifetime.signal.removeEventListener('abort', cancel)
      active--
      session.calls.delete(task)
      if (session.deadline === 0) sessions.delete(session)
    })
    session.calls.add(task)
  })
  server.maxConnections = Math.max(limit * 4, 64)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Refusal('LISTEN_FAILED')
  async function revoke(session: Session) {
    sessions.delete(session)
    session.lifetime.abort()
    await Promise.all(session.calls)
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    issue(instance: string, onceForMs?: number) {
      if (!server.listening) throw new Refusal('PROXY_CLOSED')
      const token = randomBytes(32).toString('base64url')
      const session: Session = { instance, digest: digest('Bearer ' + token), lifetime: new AbortController(), calls: new Set() }
      if (onceForMs !== undefined) session.deadline = performance.now() + units(onceForMs, 1)
      sessions.add(session)
      return { token, revoke: () => revoke(session) }
    },
    async close() {
      const closed = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      server.closeAllConnections()
      await Promise.all([...sessions].map(revoke))
      await closed
    },
  }
}

/** Send one billable Messages request through normal admission and settlement. Discard all response data.
 * @param proxy - Launcher-owned loopback listener.
 * @param model - Model with a validated tariff.
 * @param timeout - Validated probe lifetime in milliseconds for both grant and HTTP request.
 * @returns Once the ledger has committed the final usage. Uncertain calls retain their reservation.
 */
export async function probeModel(proxy: Awaited<ReturnType<typeof listen>>, model: string, timeout: number): Promise<void> {
  const grant = proxy.issue('@probe', timeout)
  let status
  try {
    const response = await fetch(proxy.url + '/v1/messages', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + grant.token, 'x-deepseek-harness-request-id': randomUUID() },
      body: JSON.stringify({ model, max_tokens: 1, stream: false, messages: [{ role: 'user', content: 'Hi' }] }),
    })
    status = response.status
    await response.body?.cancel()
  } catch {
    throw new Refusal('PROBE_FAILED', 502)
  } finally {
    await grant.revoke()
  }
  if (status === 402) throw new Refusal('BUDGET', 402)
  if (status === 429) throw new Refusal('CONCURRENCY', 429)
  if (status !== 200) throw new Refusal('PROBE_FAILED', 502)
}
