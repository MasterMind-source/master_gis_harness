/** Exercise the real listener and WAL. Only the upstream connection and keychain are replaced. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { memoryKey } from '../src/credentials.ts'
import { Ledger } from '../src/ledger.ts'
import { policySettings } from '../src/policy-store.ts'
import { listen } from '../src/proxy.ts'
import { pin } from '../src/transport.ts'
import { ToolNames } from '../../../llm/llm-deepseek/src/tool-names.ts'
import { translate } from '../../../llm/llm-deepseek/src/translate.ts'
import { providerError } from '../../../llm/llm-deepseek/src/transport.ts'
import messagesDeltas from '../../../llm/token-meter/tests/fixtures/messages-multi-delta.json' with { type: 'json' }

const key = 'fake-key-never-echo'
const rate = { context: 100, input: 1, output: 2 }
const reply = { type: 'message', usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 1 } }
const webSearch = { model: 'flash', maxUses: 5, unitPriceNanoUsd: 10 }
const tool = { type: 'web_search_20250305', name: 'web_search', max_uses: 3 }
const search = { tools: [tool], thinking: { type: 'disabled' }, stream: undefined,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Perform a web search for the query: fixture' }] }] }

function searchReply(count) {
  return { ...reply, model: 'flash', usage: { ...reply.usage, server_tool_use: { web_search_requests: count } } }
}

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis-wal-'))
  const cleanup = []
  t.after(async () => {
    for (const close of cleanup) await close()
    rmSync(path, { recursive: true })
  })
  return { path, cleanup }
}

async function rig(t, options = {}) {
  const { path, cleanup } = options.location ?? directory(t)
  const db = new Ledger(path, options.cap)
  const hits = []
  const server = createServer((req, res) => {
    req.resume()
    options.readHeaders?.(req.headers)
    hits.push(req.url)
    if (options.respond) options.respond(res, hits.length)
    else res.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const proxy = await listen(db, {
    credential: options.credential ?? (async () => key),
    rates: options.rates ?? { flash: rate }, webSearch: options.webSearch,
    visionModels: options.visionModels, concurrency: options.limit ?? 32,
    transport(body, secret, signal, _beta, metadata) {
      assert.equal(secret, key)
      options.readBody?.(JSON.parse(body))
      options.readMetadata?.(metadata)
      return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: server.address().port, path: '/messages',
          method: 'POST', agent: false, signal }, resolve)
        req.on('error', reject)
        req.end(body)
      })
    },
  })
  const a = proxy.issue('first')
  const b = proxy.issue('second')
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await proxy.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
  }
  cleanup.push(close)
  async function send(id, token = a.token, { route = '/v1/messages', stream = false, extra = {},
    messages = [], idHeader = 'x-deepseek-harness-request-id', body = {} } = {}) {
    const response = await fetch(proxy.url + route, {
      method: 'POST', headers: { ...(token && { authorization: 'Bearer ' + token }),
        [idHeader]: id, ...extra },
      body: JSON.stringify({ model: 'flash', max_tokens: 25, stream, messages, ...body }),
    })
    const text = await response.text()
    assert.ok(!text.includes(key) && !text.includes(a.token))
    return { status: response.status, text, requestId: response.headers.get('x-request-id') }
  }
  return { path, db, hits, a, b, send, close, proxy }
}

test('host policy requires an explicit per-search price and an exact token tariff with a safe combined debit', () => {
  const rates = { flash: rate }
  assert.equal(policySettings({ rates }).webSearch, undefined)
  assert.deepEqual(policySettings({ rates, webSearch }).webSearch, webSearch)
  for (const invalid of [undefined, null, 0, -1, 1.2, '1', Number.MAX_SAFE_INTEGER]) {
    for (const field of ['unitPriceNanoUsd', 'maxUses']) {
      assert.throws(() => policySettings({ rates, webSearch: { ...webSearch, [field]: invalid } }))
    }
  }
  assert.throws(() => policySettings({ rates, webSearch: { ...webSearch, model: 'unpriced' } }), /CONFIGURE_SEARCH_TARIFF/)
  assert.throws(() => policySettings({ rates, webSearch: { ...webSearch, enabled: false } }), /INVALID_POLICY/)
  assert.throws(() => policySettings({ rates, webSearch: { ...webSearch, maxUses: 1,
    unitPriceNanoUsd: Number.MAX_SAFE_INTEGER - 199 } }), /INVALID_UNITS/)
})

test('search reserves declared uses with tokens, then records cumulative fees and releases unused budget', async t => {
  const started = Promise.withResolvers()
  const bodies = []
  const policy = policySettings({ rates: { flash: rate }, webSearch })
  const { path, db, send, b, close, a } = await rig(t, { ...policy, cap: 230, readBody: body => bodies.push(body),
    respond: res => started.resolve(res) })
  const pending = send('priced', a.token, { body: search, idHeader: 'x-request-id',
    extra: { 'x-api-key': a.token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } })
  const response = await started.promise
  assert.deepEqual(bodies, [JSON.parse(JSON.stringify({ model: 'flash', max_tokens: 25, ...search }))])
  assert.equal(db.summary().pending, 1)
  assert.equal(db.summary().committed, 230)
  const concurrent = await send('concurrent', b.token)
  assert.equal(concurrent.status, 402)
  assert.deepEqual(JSON.parse(concurrent.text), { error: 'BUDGET' })
  response.end(JSON.stringify(searchReply(2)))
  assert.equal((await pending).status, 200)
  const totals = db.summary()
  assert.equal(totals.pending, 0)
  assert.equal(totals.committed, 28)
  assert.equal(totals.totalTokens, 6)
  assert.equal(totals.searchRequests, 2)
  assert.equal(totals.searchCostNanoUsd, 20)
  await close()
  assert.deepEqual(Ledger.history(path, 230), totals)
  const read = new DatabaseSync(join(path, 'usage.sqlite'), { readOnly: true })
  try {
    const row = read.prepare(`SELECT reserved,estimatedCost,status,maxUses,unitPriceNanoUsd,searchRequests,searchCostNanoUsd
      FROM requests JOIN search_usage USING(requestId) WHERE requestId='priced'`).get()
    assert.deepEqual({ ...row }, { reserved: 230, estimatedCost: 28, status: 'settled', maxUses: 3,
      unitPriceNanoUsd: 10, searchRequests: 2, searchCostNanoUsd: 20 })
  } finally { read.close() }
})

test('three searches reach upstream together and settle under the shared limit', { timeout: 30_000 }, async t => {
  const ready = Promise.withResolvers()
  const responses = []
  const { send, db, hits, b } = await rig(t, { webSearch, cap: 690, limit: 3, respond(res) {
    responses.push(res)
    if (responses.length === 3) ready.resolve()
  } })
  const calls = ['q1', 'q2', 'q3'].map(id => send(id, undefined, { body: search, idHeader: 'x-request-id' }))
  assert.equal(await Promise.race([ready.promise, ...calls]), undefined)
  assert.equal(db.summary().pending, 3)
  assert.equal(db.summary().committed, 690)
  assert.equal((await send('busy', b.token, { body: search })).status, 429)
  responses.forEach((res, i) => res.end(JSON.stringify(searchReply(i + 1))))
  const results = await Promise.all(calls)
  assert.deepEqual(results.map(result => result.status), [200, 200, 200])
  assert.equal(hits.length, 3)
  const totals = db.summary()
  assert.equal(totals.pending, 0)
  assert.equal(totals.searchRequests, 6)
  assert.equal(totals.searchCostNanoUsd, 60)
  assert.equal(totals.committed, 84)
})

test('concurrent searches reserve token and search costs across instances', { timeout: 30_000 }, async t => {
  const release = Promise.withResolvers()
  const { send, a, b, db, hits } = await rig(t, { webSearch, cap: 689, respond(res) {
    release.promise.then(() => res.end(JSON.stringify(searchReply(1))))
  } })
  const calls = [a, b, a].map(({ token }, i) => send('race-' + i, token, { body: search }))
  const rejected = await Promise.race(calls)
  assert.equal(rejected.status, 402)
  assert.deepEqual(JSON.parse(rejected.text), { error: 'BUDGET' })
  assert.equal(db.summary().pending, 2)
  assert.equal(db.summary().committed, 460)
  release.resolve()
  const results = await Promise.all(calls)
  assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 402])
  assert.equal(hits.length, 2)
  assert.equal(db.summary().committed, 36)
})

test('an aborted search blocks admission during a live search and across restarts', { timeout: 30_000 }, async t => {
  const location = directory(t)
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const { send, a, b, db, hits, close } = await rig(t, { location, webSearch, respond(res) {
    if (hits.length === 1) first.resolve(res)
    else if (hits.length === 2) second.resolve()
    else res.end(JSON.stringify(searchReply(0)))
  } })
  const live = send('a-live', a.token, { body: search })
  const response = await first.promise
  const aborted = send('z-aborted', b.token, { body: search })
  assert.equal(await Promise.race([second.promise, aborted]), undefined)
  await b.revoke()
  const failure = await aborted
  assert.equal(failure.status, 502)
  assert.deepEqual(JSON.parse(failure.text), { error: 'SEARCH_USAGE_UNKNOWN' })
  assert.equal(db.summary().pending, 2)
  const blocked = await send('blocked', a.token, { body: search })
  assert.equal(blocked.status, 503)
  assert.deepEqual(JSON.parse(blocked.text), { error: 'SEARCH_USAGE_PENDING' })
  response.end(JSON.stringify(searchReply(2)))
  assert.equal((await live).status, 200)
  assert.equal(db.summary().pending, 1)
  assert.equal(db.summary().committed, 258)
  assert.equal((await send('chat')).status, 503)
  assert.equal(hits.length, 2)
  await close()
  const restarted = await rig(t, { location, webSearch })
  const later = await restarted.send('later', undefined, { body: search })
  assert.equal(later.status, 503)
  assert.deepEqual(JSON.parse(later.text), { error: 'SEARCH_USAGE_PENDING' })
  assert.equal(restarted.db.summary().committed, 258)
  assert.equal(restarted.hits.length, 0)
})

test('only independent billing evidence limits a missing-count failure to search across restarts', async t => {
  const location = directory(t)
  const first = await rig(t, { location, webSearch, respond: res => res.end(JSON.stringify({
    ...reply, model: 'flash', stop_reason: 'end_turn', content: [{ type: 'text', text: 'private-answer' }],
  })) })
  assert.equal((await first.send('bounded', undefined, { body: search })).status, 502)
  assert.equal((await first.send('chat')).status, 503)
  assert.equal((await first.send('more', undefined, { body: search })).status, 503)
  assert.equal(first.hits.length, 1)
  await first.close()
  const quote = Ledger.inspectSearch(location.path, 'bounded')
  assert.equal(quote.classification, 'global')
  const writer = new Ledger(location.path)
  try {
    writer.reconcileSearch(quote, { kind: 'bound', requestId: 'bounded', model: 'flash', unitPriceNanoUsd: 10,
      maxSearchRequests: 2, maxTotalNanoUsd: 28 })
    assert.equal(writer.summary().committed, 230)
    assert.equal(writer.summary().pending, 1)
    assert.equal(writer.summary().searchRequests, 0)
  } finally { writer.close() }

  const disabled = await rig(t, { location, cap: 430 })
  assert.equal((await disabled.send('bounded')).status, 409)
  assert.equal((await disabled.send('chat')).status, 200)
  assert.equal(disabled.db.summary().committed, 238)
  assert.equal((await disabled.send('depleted')).status, 402)
  await disabled.close()
  const enabled = await rig(t, { location, webSearch, cap: 500 })
  assert.equal((await enabled.send('again', undefined, { body: search })).status, 503)
  assert.equal((await enabled.send('ordinary')).status, 200)
  assert.equal(enabled.hits.length, 1)
  assert.equal(enabled.db.summary().committed, 246)
  assert.equal(enabled.db.summary().pending, 1)
})

test('transport exceptions and response details never enter the search audit or ledger', async t => {
  for (const [stage, status, errorClass] of [
    ['transport', null, 'unclassified'], ['response', 403, 'unauthorized'], ['response', 200, 'unclassified'],
  ]) {
    const privateText = 'private-text-' + key
    const { send, close, path } = await rig(t, { webSearch,
      readBody() { if (stage === 'transport') throw new Error(privateText) },
      respond(res) { res.writeHead(status, { 'x-private': privateText }).end(privateText) },
    })
    assert.equal((await send('audit', undefined, { body: search })).status, 502)
    assert.equal((await send('blocked')).status, 503)
    await close()
    const file = join(path, 'usage.sqlite')
    const read = new DatabaseSync(file, { readOnly: true })
    try {
      const row = read.prepare('SELECT stage,httpStatus,errorClass FROM search_audit').get()
      assert.deepEqual({ ...row }, { stage, httpStatus: status, errorClass })
    } finally { read.close() }
    const bytes = readFileSync(file)
    for (const value of [key, 'private-text-', 'x-private', 'Perform a web search']) assert.equal(bytes.includes(value), false)
  }
})

function messageFailureRows(path) {
  const read = new DatabaseSync(join(path, 'usage.sqlite'), { readOnly: true })
  try {
    assert.equal(read.prepare('SELECT count(*) AS count FROM search_usage').get().count, 0)
    assert.equal(read.prepare('SELECT count(*) AS count FROM search_audit').get().count, 0)
    return read.prepare(`SELECT code,httpStatus,retryable,status,reserved,promptTokens,completionTokens,totalTokens,estimatedCost
      FROM message_failures JOIN requests USING(requestId) ORDER BY requestId`).all().map(row => ({ ...row }))
  } finally { read.close() }
}

function unknownFailure(code, httpStatus, retryable) {
  return { code, httpStatus, retryable: Number(retryable), status: 'unknown', reserved: 200,
    promptTokens: null, completionTokens: null, totalTokens: null, estimatedCost: null }
}

test('structured HTTP and SSE refusals suppress retries even on transient statuses', async t => {
  const detail = { message: key }
  const cases = [
    [429, JSON.stringify({ error: { ...detail, type: 'refusal' } })],
    [500, JSON.stringify({ error: { ...detail, code: 'content_filter' } })],
    [500, JSON.stringify({ error: 'MODEL_REFUSED' })],
    [200, `event: error\ndata: ${JSON.stringify({ error: { ...detail, stop_reason: 'refusal' } })}\n\n`],
    [200, `data: ${JSON.stringify({ type: 'error', error: { ...detail, code: 'MODEL_REFUSED' } })}\n\n`],
  ]
  for (const [status, body] of cases) {
    const { send, hits, db, path, close } = await rig(t, { respond: res => res.writeHead(status).end(body) })
    const response = await send('refused', undefined, { stream: true })
    assert.equal(response.status, 502)
    const failure = JSON.parse(response.text)
    assert.deepEqual(failure, { error: 'MODEL_REFUSED', retryable: false })
    assert.equal(providerError(failure, response.status).code, 'MODEL_REFUSED')
    assert.deepEqual(hits, ['/messages'])
    assert.equal(db.summary().pending, 1)
    await close()
    assert.equal(messageFailureRows(path)[0].retryable, 0)
  }
})

test('after progressive delivery the proxy ends with one redacted refusal frame', async t => {
  const start = 'data: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n'
  const { send, hits, db } = await rig(t, { respond(res) {
    res.end(start + `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'content_filter', message: key } })}\n\n`)
  } })
  const response = await send('partial', undefined, { stream: true })
  assert.equal(response.text, start + 'event: error\ndata: {"type":"error","error":"MODEL_REFUSED","retryable":false}\n\n')
  assert.deepEqual(hits, ['/messages'])
  assert.equal(db.summary().pending, 1)
})

test('search refusal preserves the pending search debit and stops retries', async t => {
  const { send, hits, db } = await rig(t, { webSearch, respond: res => res.writeHead(500).end('{"code":"refusal"}') })
  const response = await send('search-refused', undefined, { body: search })
  assert.deepEqual(JSON.parse(response.text), { error: 'MODEL_REFUSED', retryable: false })
  assert.equal(db.summary().committed, 230)
  assert.deepEqual(hits, ['/messages'])
})

test('ordinary Messages failures expose only the allowlisted code and retry decision', async t => {
  const privateText = 'private-upstream-body ' + key
  const cases = [
    { native: 'EAI_AGAIN', code: 'UPSTREAM_DNS_ERROR', retryable: true },
    { native: 'ENOTFOUND', code: 'UPSTREAM_DNS_ERROR', retryable: false },
    { native: 'CERT_HAS_EXPIRED', code: 'UPSTREAM_TLS_ERROR', retryable: false },
    { native: 'ETIMEDOUT', code: 'UPSTREAM_TIMEOUT', retryable: true },
    { http: 503, body: privateText, code: 'UPSTREAM_HTTP_ERROR', retryable: true },
    { http: 404, body: privateText, code: 'UPSTREAM_HTTP_ERROR', retryable: false },
    { http: 200, body: privateText, code: 'UPSTREAM_HTTP_ERROR', retryable: false },
    { http: 200, body: `data: ${JSON.stringify({ type: 'error', error: privateText })}\n\n`, stream: true,
      code: 'UPSTREAM_HTTP_ERROR', retryable: false },
    { http: 200, body: `event: error\ndata: ${JSON.stringify({ message: 'private-upstream-body' })}\n\n`, stream: true,
      code: 'UPSTREAM_HTTP_ERROR', retryable: false },
    { http: 200, body: 'data: {', stream: true, code: 'UPSTREAM_SSE_TRUNCATED', retryable: false },
    { http: 200, body: JSON.stringify({ type: 'message' }), code: 'USAGE_MISSING', retryable: false },
    { http: 200, body: JSON.stringify({ ...reply, usage: { input_tokens: -1, output_tokens: 0 } }),
      code: 'USAGE_MISSING', retryable: false },
    { http: 200, body: 'data: {"type":"message_stop"}\n\n', stream: true, code: 'USAGE_MISSING', retryable: false },
  ]
  for (const { native, http, body, stream, code, retryable } of cases) {
    const { send, close, path, db } = await rig(t, { webSearch,
      readMetadata({ requestId }) {
        if (requestId === 'failed' && native) throw Object.assign(new Error(privateText), { code: native })
      },
      respond(res, count) {
        if (!native && count === 1) res.writeHead(http, { 'x-private': privateText }).end(body)
        else res.end(JSON.stringify(reply))
      },
    })
    const failed = await send('failed', undefined, { stream })
    assert.equal(failed.status, 502)
    assert.deepEqual(JSON.parse(failed.text), { error: code, retryable })
    assert.equal(db.summary().committed, 200)
    assert.equal((await send('next')).status, 200)
    assert.equal(db.summary().committed, 208)
    await close()
    assert.deepEqual(messageFailureRows(path), [unknownFailure(code, http ?? null, retryable)])
    const bytes = readFileSync(join(path, 'usage.sqlite'))
    for (const value of [key, 'private-upstream-body', 'x-private']) assert.equal(bytes.includes(value), false)
  }
})

test('SSE abort after headers withholds the terminal event and retains the full debit', { timeout: 10_000 }, async t => {
  for (const byClient of [false, true]) {
    const upstream = Promise.withResolvers()
    const initial = 'data: ' + JSON.stringify({ type: 'message_start', message: reply }) + '\n\n'
    const delta = 'data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n'
    const { a, proxy, path, close, send } = await rig(t, { respond(res, count) {
      if (count === 1) {
        res.write(initial + delta)
        upstream.resolve(res)
      } else res.end(JSON.stringify(reply))
    } })
    const controller = new AbortController()
    const response = await fetch(proxy.url + '/v1/messages', {
      method: 'POST', signal: controller.signal,
      headers: { authorization: 'Bearer ' + a.token, 'x-request-id': 'interrupted' },
      body: JSON.stringify({ model: 'flash', max_tokens: 25, stream: true, messages: [] }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const reader = response.body.getReader()
    let received = ''
    while (!received.includes(delta)) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      received += Buffer.from(value).toString()
    }
    const ended = assert.rejects(reader.read())
    if (byClient) controller.abort()
    else (await upstream.promise).destroy()
    await ended
    await a.revoke()
    assert.equal(received, initial + delta)
    assert.equal((await send('later', proxy.issue('another').token)).status, 200)
    await close()
    assert.deepEqual(messageFailureRows(path), [unknownFailure(byClient ? 'CLIENT_ABORTED' : 'UPSTREAM_SSE_TRUNCATED', 200, false)])
  }
})

test('legacy ordinary unknown reservations remain fully charged and cannot be finished again', async t => {
  const location = directory(t)
  const first = await rig(t, { location })
  const ids = ['legacy-request-1', 'legacy-request-2', 'legacy-request-3']
  const historicalRate = { context: 1_048_576, input: 140, output: 280 }
  for (const id of ids) {
    first.db.reserve(id, 'first', 'flash', historicalRate)
    first.db.finish(id, historicalRate)
  }
  await first.close()
  const legacy = new DatabaseSync(join(location.path, 'usage.sqlite'))
  try { legacy.exec('DROP TABLE message_failures') } finally { legacy.close() }
  const { db, send, close } = await rig(t, { location, webSearch, rates: { flash: historicalRate }, cap: 1_000_000_000 })
  for (const id of ids) assert.throws(() => db.finish(id, historicalRate, { prompt: 4, completion: 2 }), /RESERVATION_MISSING/)
  assert.equal(db.summary().committed, 880_803_840)
  assert.equal(db.summary().pending, 3)
  assert.equal((await send('cap')).status, 402)
  await close()
  assert.deepEqual(messageFailureRows(location.path), [])
})

test('only the priced model can use the approved server tool while local web_search schemas remain ordinary tools', async t => {
  const disabled = await rig(t)
  assert.equal((await disabled.send('disabled', undefined, { body: search })).status, 403)
  assert.deepEqual(disabled.hits, [])
  const { send, db, hits } = await rig(t, { webSearch, rates: { flash: rate, other: rate } })
  const unpriced = await send('other', undefined, { body: { ...search, model: 'other' } })
  assert.equal(JSON.parse(unpriced.text).error, 'CONFIGURE_SEARCH_TARIFF')
  const local = { name: 'web_search', input_schema: { type: 'object' } }
  for (const tools of [null, {}, [null], [tool, tool], [{ ...tool, type: 'web_fetch_20250910' }],
    [{ ...tool, type: 'web_search' }], [{ ...tool, name: 'other' }], [{ ...tool, type: undefined }],
    [local, { ...tool, type: 'unknown' }], [{ ...tool, input_schema: {} }],
    ...[undefined, null, 0, -1, 1.5, '2', true, 6, Number.MAX_SAFE_INTEGER].map(max_uses => [{ ...tool, max_uses }])]) {
    assert.equal((await send('invalid', undefined, { body: { tools } })).status, 400)
  }
  assert.deepEqual(hits, [])
  assert.equal(db.summary().requests, 0)
  const tools = [local, { ...local, name: 'local', type: 'custom' }]
  assert.equal((await disabled.send('local', undefined, { body: { tools } })).status, 200)
  assert.equal(disabled.db.summary().committed, 8)
})

test('the combined search and token reservation must fit remaining budget even for zero actual searches', async t => {
  const { send, db, hits } = await rig(t, { webSearch, cap: 257, respond: res => res.end(JSON.stringify(searchReply(0))) })
  const body = { tools: [{ ...tool, max_uses: 5 }] }
  assert.equal((await send('zero', undefined, { body })).status, 200)
  assert.equal(db.summary().pending, 0)
  assert.equal(db.summary().committed, 8)
  assert.equal((await send('over', undefined, { body })).status, 402)
  assert.equal(hits.length, 1)
  assert.equal((await send('chat')).status, 200)
  assert.equal(db.summary().committed, 16)
})

test('missing, malformed, over-limit or mismatched search reports retain the full debit and halt uncapped sessions', async t => {
  for (const payload of [reply, { ...reply, model: 'flash' }, { ...searchReply(1), model: 'other' },
    { ...reply, model: 'flash', stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 1 } }, { ...reply, usage: { server_tool_use: {} } },
    ...[undefined, null, -1, 0.5, '1', false, 4].map(searchReply)]) {
    const { send, b, db, hits, close } = await rig(t, { webSearch, respond: res => res.end(JSON.stringify(payload)) })
    const result = await send('bad', undefined, { body: search })
    assert.equal(result.status, 502)
    assert.equal(JSON.parse(result.text).error, 'SEARCH_USAGE_UNKNOWN')
    assert.equal(db.summary().pending, 1)
    assert.equal(db.summary().committed, 230)
    assert.equal(db.summary().totalTokens, 0)
    const later = await send('chat', b.token)
    assert.equal(later.status, 503)
    assert.equal(JSON.parse(later.text).error, 'SEARCH_USAGE_PENDING')
    assert.equal((await send('blocked', undefined, { body: search })).status, 503)
    assert.equal(hits.length, 1)
    await close()
  }
})

test('unexpected search charges on plain chat cannot settle at token prices', async t => {
  for (const count of [1, '0']) {
    const { send, db, hits } = await rig(t, { respond: res => res.end(JSON.stringify(searchReply(count))) })
    assert.equal((await send('chat')).status, 502)
    assert.equal(db.summary().pending, 1)
    assert.equal(db.summary().committed, 200)
    assert.equal((await send('later')).status, 503)
    assert.equal(hits.length, 1)
  }
})

test('upstream search auth failures retain the reservation and halt further admissions', async t => {
  for (const status of [401, 403]) {
    const { send, b, db, hits, close } = await rig(t, { webSearch, respond: res => res.writeHead(status).end(key) })
    const result = await send('search-auth-' + status, undefined, { body: search })
    assert.equal(result.status, 502)
    assert.deepEqual(JSON.parse(result.text), { error: 'SEARCH_USAGE_UNKNOWN' })
    assert.equal(db.summary().pending, 1)
    assert.equal(db.summary().committed, 230)
    const later = await send('chat', b.token)
    assert.equal(later.status, 503)
    assert.deepEqual(JSON.parse(later.text), { error: 'SEARCH_USAGE_PENDING' })
    assert.equal(hits.length, 1)
    await close()
  }
})

test('search SSE requires a complete stream and a cumulative final count even when message_start reports zero', async t => {
  const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
  const start = frame({ type: 'message_start', message: searchReply(0) })
  const delta = count => frame({ type: 'message_delta', usage: { output_tokens: 2,
    ...(count !== undefined && { server_tool_use: { web_search_requests: count } }) } })
  const stop = frame({ type: 'message_stop' })
  const body = { ...search, stream: true }
  const valid = start + delta() + delta(1) + delta(2) + stop
  const ok = await rig(t, { webSearch, respond: res => res.end(valid) })
  assert.equal((await ok.send('valid', undefined, { body })).text, valid)
  assert.equal(ok.db.summary().committed, 28)
  assert.equal(ok.db.summary().searchRequests, 2)
  for (const tail of [delta() + stop, delta(1) + delta() + stop, delta(-1) + stop, delta(2) + delta(1) + stop, delta(1)]) {
    const { send, db, hits } = await rig(t, { webSearch, respond: res => res.end(start + tail) })
    assert.equal((await send('invalid', undefined, { body })).status, 502)
    assert.equal(db.summary().pending, 1)
    assert.equal(db.summary().committed, 230)
    assert.equal((await send('later')).status, 503)
    assert.equal(hits.length, 1)
  }
})

test('a pending search survives a tariff mismatch and restart with search disabled', async t => {
  const location = directory(t)
  const db = new Ledger(location.path)
  const priced = { ...rate, search: webSearch }
  const usage = { prompt: 4, completion: 2, searchRequests: 2 }
  const changes = [rate, { ...priced, input: 2 }, { ...priced, search: { ...webSearch, unitPriceNanoUsd: 1 } }]
  for (const i of changes.keys()) db.reserve('pending-' + i, 'first', 'flash', priced)
  db.reserve('no-count', 'first', 'flash', priced)
  for (const [i, changed] of changes.entries()) {
    assert.throws(() => db.finish('pending-' + i, changed, usage), /SEARCH_USAGE_UNKNOWN/)
  }
  assert.throws(() => db.finish('no-count', priced, { prompt: 4, completion: 2 }), /SEARCH_USAGE_UNKNOWN/)
  db.close()
  for (const i of changes.keys()) {
    assert.equal(Ledger.inspectSearch(location.path, 'pending-' + i).classification, 'global')
  }
  const restarted = await rig(t, { location })
  assert.equal(restarted.db.summary().committed, 1000)
  assert.equal(restarted.db.summary().pending, 4)
  assert.equal((await restarted.send('later')).status, 503)
  assert.deepEqual(restarted.hits, [])
})

test('generic memory credentials require the fixed provider origin and requested model', () => {
  const config = 'API_BASE_URL=https://api.deepseek.com\nAPI_MODEL=flash\nAPI_KEY=fixture'
  assert.equal(memoryKey(config, 'flash'), 'fixture')
  assert.equal(memoryKey('DEEPSEEK_API_KEY=fixture', 'flash'), 'fixture')
  assert.throws(() => memoryKey(config, 'other'), /CREDENTIAL_UNAVAILABLE/)
  for (const origin of ['', 'http://api.deepseek.com', 'https://api.deepseek.com.evil', 'https://api.deepseek.com/other']) {
    assert.throws(() => memoryKey(config.replace('https://api.deepseek.com', origin), 'flash'))
  }
})

test('shared usage sums reported tokens across instances and restarts without estimating pending requests', async t => {
  const location = directory(t)
  const { db, send, b, close } = await rig(t, { location })
  const totals = ledger => {
    const { promptTokens, completionTokens, totalTokens } = ledger.summary()
    return [promptTokens, completionTokens, totalTokens]
  }
  assert.deepEqual(totals(db), [0, 0, 0])
  await send('first')
  await send('second', b.token)
  db.reserve('lost', 'first', 'flash', rate)
  db.finish('lost', rate)
  db.reserve('active', 'second', 'flash', rate)
  assert.deepEqual(totals(db), [8, 4, 12])
  await close()
  const restarted = await rig(t, { location })
  assert.equal(restarted.db.summary().pending, 2)
  assert.deepEqual(totals(restarted.db), [8, 4, 12])
})

test('a lower cap after restart counts both the original reservation and the settled cost', async t => {
  const location = directory(t)
  const first = await rig(t, { location, cap: 500 })
  assert.equal((await first.send('spent')).status, 200)
  first.db.reserve('outstanding', 'second', 'flash', rate)
  const before = first.db.summary()
  assert.equal(before.committed, 208)
  await first.close()
  const restarted = await rig(t, { location, cap: 407 })
  assert.equal((await restarted.send('blocked')).status, 402)
  assert.deepEqual(restarted.hits, [])
  assert.deepEqual(restarted.db.summary(), { ...before, budgetCap: 407 })
})

test('1 | simultaneous reservations across instances cannot oversubscribe the cap', async t => {
  const gate = Promise.withResolvers()
  const { send, a, b, hits, db } = await rig(t, {
    cap: 400, respond(res) { gate.promise.then(() => res.end(JSON.stringify(reply))) },
  })
  let rejected = 0
  const results = await Promise.all(Array.from({ length: 24 }, async (_, i) => {
    const result = await send('race-' + i, i % 2 ? a.token : b.token)
    if (result.status === 402 && ++rejected === 22) {
      assert.equal(db.summary().committed, 400)
      gate.resolve()
    }
    return result.status
  }))
  assert.equal(rejected, 22)
  assert.equal(results.filter(status => status === 200).length, 2)
  assert.equal(hits.length, 2)
  assert.equal(db.summary().committed, 16)
})

test('2 | duplicate request ID rejected in-flight and after restart across instances', async t => {
  const location = directory(t)
  const { send, b, hits, close } = await rig(t, { location })
  const statuses = await Promise.all([send('same'), send('same', b.token)])
  assert.deepEqual(statuses.map(r => r.status).sort(), [200, 409])
  assert.equal(hits.length, 1)
  await close()
  const restarted = await rig(t, { location })
  assert.equal((await restarted.send('same')).status, 409)
  assert.equal(restarted.hits.length, 0)
})

test('3 | process killed without closing SQLite retains a committed reservation', async t => {
  const location = directory(t)
  const { path } = location
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Ledger } from '${new URL('../src/ledger.ts', import.meta.url).href}'
    const db = new Ledger(process.argv[1], 200)
    db.reserve('lost','first','flash', ${JSON.stringify(rate)})
    process.kill(process.pid, 'SIGKILL')`, path], { timeout: 5000 })
  if (process.platform !== 'win32') assert.equal(child.signal, 'SIGKILL')
  assert.ok(statSync(join(path, 'usage.sqlite-wal')).size > 0)
  const { db, send, hits } = await rig(t, { location, cap: 200 })
  assert.equal(db.summary().pending, 1)
  assert.equal((await send('other')).status, 402)
  assert.equal((await send('lost')).status, 409)
  assert.equal(hits.length, 0)
})

test('4 | actual SQLite page quota exhaustion refuses outbound traffic and latches closed', async t => {
  const original = DatabaseSync.prototype.exec
  let quota, connection
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = original.call(this, sql)
    if (sql.includes('CREATE TABLE')) {
      connection = this
      quota = this.prepare('PRAGMA page_count').get().page_count
      this.exec('PRAGMA max_page_count=' + quota)
    }
    return result
  })
  const { db, hits, send } = await rig(t)
  assert.ok(quota > 0)
  // Roll back a dry run that finds the first insert requiring another page.
  let count = 0
  connection.exec('BEGIN IMMEDIATE')
  assert.throws(() => {
    for (; count < 500; count++) connection.prepare(
      "INSERT INTO requests(requestId,instanceId,model,reserved,status) VALUES(?, 'first','flash',200,'reserved')"
    ).run(String(count).padStart(128, 'x'))
  }, e => e.errcode === 13)
  assert.equal(connection.isTransaction, false)
  for (let i = 0; i < count; i++) db.reserve(String(i).padStart(128, 'x'), 'first', 'flash', rate)
  assert.equal((await send('q'.repeat(128))).status, 503)
  assert.equal(db.summary().failed, true)
  assert.equal((await send('tiny')).status, 503)
  assert.equal(hits.length, 0)
})

test('read-only WAL writer cannot forward even one request', async t => {
  const original = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN IMMEDIATE') original.call(this, 'PRAGMA query_only=ON')
    return original.call(this, sql)
  })
  const { send, hits } = await rig(t)
  assert.equal((await send('readonly')).status, 503)
  assert.equal(hits.length, 0)
})

test('only one writer, private database and WAL, uncapped objective counters', async t => {
  const { path, send, close, db } = await rig(t, { cap: null })
  assert.throws(() => new Ledger(path), /locked/)
  for (const filename of ['usage.sqlite', 'usage.sqlite-wal']) {
    if (process.platform !== 'win32') assert.equal(statSync(join(path, filename)).mode & 0o777, 0o600)
  }
  for (let i = 0; i < 4; i++) assert.equal((await send('id' + i)).status, 200)
  assert.equal(db.summary().committed, 32)
  await close()
  const read = new DatabaseSync(join(path, 'usage.sqlite'), { readOnly: true })
  try {
    assert.equal(read.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    const row = read.prepare('SELECT * FROM requests WHERE requestId=?').get('id0')
    assert.deepEqual({ ...row, createdAt: 0 }, {
      createdAt: 0, requestId: 'id0', instanceId: 'first', model: 'flash', reserved: 200, status: 'settled',
      promptTokens: 4, completionTokens: 2, totalTokens: 6, estimatedCost: 8,
      sessionId: null, inlineImageCount: 0, inlineImageBytes: 0,
    })
  } finally { read.close() }
})

test('preserves upstream auth status without relaying the provider body', async t => {
  for (const status of [401, 403]) {
    const { send } = await rig(t, { respond: res => res.writeHead(status).end(key) })
    const reply = await send('auth-' + status, undefined, { stream: true })
    assert.equal(reply.status, status)
    assert.deepEqual(JSON.parse(reply.text), { error: 'AUTH' })
  }
})

test('a priced text model cannot send images without a vision allowlist', async t => {
  const { send, hits } = await rig(t)
  const image = { type: 'image', source: { type: 'file', file_id: 'fixture' } }
  for (const block of [image, { type: 'tool_result', content: [image] }]) {
    const result = await send('image', undefined, { messages: [{ role: 'user', content: [block] }] })
    assert.equal(result.status, 400)
    assert.equal(JSON.parse(result.text).error, 'VISION_MODEL_REQUIRED')
  }
  assert.deepEqual(hits, [])
  assert.equal((await send('text')).status, 200)
})

test('loopback correlation records image totals, withholds headers and leaves compact and probe sessions unlinked', async t => {
  const location = directory(t)
  const legacy = new Ledger(location.path)
  legacy.reserve('legacy', 'first', 'flash', rate)
  legacy.close()
  const old = new DatabaseSync(join(location.path, 'usage.sqlite'))
  try {
    old.exec(`DROP TABLE search_usage;
      ALTER TABLE requests DROP COLUMN sessionId;
      ALTER TABLE requests DROP COLUMN inlineImageCount;
      ALTER TABLE requests DROP COLUMN inlineImageBytes;`)
  } finally { old.close() }
  const prior = Ledger.history(location.path, null)
  assert.equal(prior.committed, 200)
  assert.equal(prior.searchRequests, 0)
  assert.equal(prior.searchCostNanoUsd, 0)

  const seen = []
  const outbound = []
  const { path, send, close, proxy, a } = await rig(t, { location, visionModels: ['flash'],
    readMetadata: value => seen.push(value), readHeaders: value => outbound.push(value) })
  const extra = { 'x-deepseek-harness-session-id': 'work-session' }
  const prose = 'private-request-text-fixture'
  const base64 = Buffer.from('private-image-fixture').toString('base64')
  const image = { type: 'image', source: { type: 'base64', data: base64 } }
  const messages = [{ role: 'user', content: [{ type: 'text', text: prose }, image,
    { type: 'tool_result', content: [image] }, { type: 'image', source: { type: 'file', file_id: 'fixture' } }] }]
  const business = await send('turn-1', undefined, { idHeader: 'x-request-id', extra, messages })
  assert.equal(business.status, 200)
  assert.equal(business.requestId, 'turn-1')
  const compact = await send('compact-1', undefined, { extra: { ...extra, 'x-deepseek-harness-compact': '1' } })
  assert.equal(compact.status, 200)
  assert.equal(compact.requestId, 'compact-1')
  const grant = proxy.issue('@probe', 5000)
  assert.equal((await send('probe-1', grant.token, { extra })).status, 200)
  const invalid = await send('bad-session', undefined, { extra: { 'x-deepseek-harness-session-id': 'invalid/id' } })
  assert.equal(invalid.status, 400)
  assert.equal(JSON.parse(invalid.text).error, 'INVALID_SESSION_ID')
  assert.equal((await send('two-ids', undefined, { extra: { 'x-request-id': 'other' } })).status, 400)
  const totals = { inlineImageCount: 2, inlineImageBytes: 2 * base64.length }
  assert.deepEqual(seen, [
    { requestId: 'turn-1', sessionId: 'work-session', ...totals },
    { requestId: 'compact-1', sessionId: null, inlineImageCount: 0, inlineImageBytes: 0 },
    { requestId: 'probe-1', sessionId: null, inlineImageCount: 0, inlineImageBytes: 0 },
  ])
  assert.ok(seen.every(Object.isFrozen))
  assert.equal(outbound.length, 3)
  for (const headers of outbound) {
    for (const name of ['x-request-id', 'x-deepseek-harness-request-id', 'x-deepseek-harness-session-id',
      'x-deepseek-harness-compact', 'authorization']) assert.equal(headers[name], undefined)
  }
  for (const file of ['usage.sqlite', 'usage.sqlite-wal']) {
    const bytes = readFileSync(join(path, file))
    for (const value of [prose, base64, key, a.token]) assert.ok(!bytes.includes(value))
  }
  await close()
  const read = new DatabaseSync(join(path, 'usage.sqlite'), { readOnly: true })
  try {
    const rows = read.prepare('SELECT requestId,sessionId,inlineImageCount,inlineImageBytes FROM requests ORDER BY rowid').all()
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { requestId: 'legacy', sessionId: null, inlineImageCount: null, inlineImageBytes: null }, ...seen,
    ])
  } finally { read.close() }
})

test('fixed route rejects SSRF, mixed DNS and redirect targets without following Location', async t => {
  for (const ip of ['127.1.2.3', '10.0.0.1', '100.100.100.200', '169.254.169.254', '192.168.1.1',
    '172.16.1.2', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fc00::a', 'fe80::1']) {
    assert.throws(() => pin(['1.1.1.1', ip]))
  }
  assert.equal(pin(['1.1.1.1']), '1.1.1.1')
  const { send, db, hits } = await rig(t, { respond(res) {
    res.writeHead(307, { location: 'http://127.0.0.1:' + res.socket.localPort + '/redirect' })
    res.end(key)
  } })
  assert.equal((await send('ssrf', undefined, { route: '/v1/messages?url=http://169.254.169.254' })).status, 404)
  assert.equal((await send('redirect')).status, 502)
  assert.deepEqual(hits, ['/messages'])
  assert.equal(db.summary().pending, 1)
})

test('missing keyring, empty secret and credential errors stay local and redacted', async t => {
  for (const credential of [async () => undefined, async () => '', async () => { throw Error(key) }]) {
    const { send, db, hits } = await rig(t, { credential })
    assert.equal((await send('missing')).status, 503)
    assert.equal(hits.length, 0)
    assert.equal(db.summary().requests, 0)
  }
})

test('missing, wrong and revoked Bearer tokens plus competing uncapped calls', async t => {
  const started = Promise.withResolvers()
  const { send, a, b, hits } = await rig(t, { limit: 1, respond: started.resolve })
  for (const token of ['', 'bad']) assert.equal((await send('no', token)).status, 401)
  await a.revoke()
  assert.equal((await send('old')).status, 401)
  const pending = send('live', b.token)
  const response = await started.promise
  assert.equal((await send('busy', b.token)).status, 429)
  response.end(JSON.stringify(reply))
  assert.equal((await pending).status, 200)
  assert.equal(hits.length, 1)
})

test('one-time Bearer admits one racing call and rejects both replay and expired grants', async t => {
  const { proxy, send, hits } = await rig(t)
  assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+$/u)
  const grant = proxy.issue('single', 30_000)
  const pair = await Promise.all(['left', 'right'].map(id => send(id, grant.token)))
  assert.deepEqual(pair.map(row => row.status).sort(), [200, 401])
  assert.equal((await send('replay', grant.token)).status, 401)
  const expired = proxy.issue('expired', 1)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await send('late', expired.token)).status, 401)
  assert.equal(hits.length, 1)
})

test('Messages SSE settles the same multi-delta refusal usage as token-meter', async t => {
  const { send, db } = await rig(t, { respond(res) {
    res.end(messagesDeltas.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''))
  } })
  const response = await send('stream', undefined, { stream: true })
  assert.equal(response.status, 200)
  assert.match(response.text, /"stop_reason":"refusal"/u)
  assert.match(response.text, /message_stop/u)
  const { promptTokens, completionTokens, totalTokens, committed } = db.summary()
  assert.deepEqual({ promptTokens, completionTokens, totalTokens, committed },
    { promptTokens: 21, completionTokens: 7, totalTokens: 28, committed: 35 })
})

test('sparse Messages deltas bill exactly the counters emitted to token-meter', async t => {
  const events = [
    messagesDeltas[0],
    { type: 'message_delta', usage: { input_tokens: 8, output_tokens: 3 } },
    { type: 'message_delta', usage: { cache_read_input_tokens: 13 } },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ]
  const { send, db } = await rig(t, { respond(res) {
    res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
  } })
  assert.equal((await send('sparse', undefined, { stream: true })).status, 200)
  async function* upstream() { yield* events }
  const chunks = await Array.fromAsync(translate(upstream(), 'flash', new ToolNames([], [])))
  const usage = chunks.find(chunk => chunk.type === 'usage').usage
  const { promptTokens, completionTokens, totalTokens, committed } = db.summary()
  assert.equal(promptTokens, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)
  assert.equal(completionTokens, usage.outputTokens)
  assert.equal(totalTokens, usage.totalTokens)
  assert.deepEqual([promptTokens, completionTokens, totalTokens, committed], [24, 7, 31, 38])
})

test('Messages responses without verifiable usage retain the full debit', async t => {
  const broken = await rig(t, { respond(res) { res.end(JSON.stringify({ type: 'message', text: key })) } })
  assert.equal((await broken.send('missing')).status, 502)
  assert.equal(broken.db.summary().committed, 200)
})

test('live WAL permission changes stop admission before a descriptor can write through them', { skip: process.platform === 'win32' }, async t => {
  const { path, hits, send } = await rig(t)
  const wal = join(path, 'usage.sqlite-wal')
  chmodSync(wal, 0o400)
  try {
    assert.equal((await send('permission')).status, 503)
    assert.equal(hits.length, 0)
  } finally { chmodSync(wal, 0o600) }
})

test('an interrupted stream retains the full debit, without a terminal message', async t => {
  const { send, db, hits } = await rig(t, { cap: 200, respond(res) {
    res.end('data: {"type":"message_start","message":{"usage":{"input_tokens":2}}}\n\n')
  } })
  await assert.rejects(send('truncated', undefined, { stream: true }))
  assert.equal(db.summary().committed, 200)
  assert.equal(db.summary().pending, 1)
  assert.equal((await send('later')).status, 402)
  assert.equal(hits.length, 1)
})

test('settlement failure keeps the debit and blocks further traffic', async t => {
  const exec = DatabaseSync.prototype.exec
  let transaction = 0
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN IMMEDIATE' && ++transaction === 2) exec.call(this, 'PRAGMA query_only=ON')
    return exec.call(this, sql)
  })
  const { send, db, hits } = await rig(t)
  assert.equal((await send('cannot-settle')).status, 503)
  assert.equal(db.summary().pending, 1)
  assert.equal(db.summary().committed, 200)
  assert.equal((await send('no-retry')).status, 503)
  assert.equal(hits.length, 1)
})

test('revoking a session cancels live transport and closes the proxy port on shutdown', async t => {
  const connected = Promise.withResolvers()
  const { a, send, db, proxy, close } = await rig(t, { respond: connected.resolve })
  const pending = send('pending')
  await connected.promise
  await a.revoke()
  assert.equal((await pending).status, 502)
  assert.equal(db.summary().pending, 1)
  await close()
  await assert.rejects(fetch(proxy.url, { signal: AbortSignal.timeout(1000) }))
})
