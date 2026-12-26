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
import { listen } from '../src/proxy.ts'
import { pin } from '../src/transport.ts'

const key = 'fake-key-never-echo'
const rate = { context: 100, input: 1, output: 2 }
const reply = { type: 'message', usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 1 } }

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
    if (options.respond) options.respond(res)
    else res.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const proxy = await listen(db, {
    credential: options.credential ?? (async () => key),
    rates: { flash: rate }, visionModels: options.visionModels, concurrency: options.limit ?? 32,
    transport(body, secret, signal, _beta, metadata) {
      assert.equal(secret, key)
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
    messages = [], idHeader = 'x-deepseek-harness-request-id' } = {}) {
    const response = await fetch(proxy.url + route, {
      method: 'POST', headers: { ...(token && { authorization: 'Bearer ' + token }),
        [idHeader]: id, ...extra },
      body: JSON.stringify({ model: 'flash', max_tokens: 25, stream, messages }),
    })
    const text = await response.text()
    assert.ok(!text.includes(key) && !text.includes(a.token))
    return { status: response.status, text, requestId: response.headers.get('x-request-id') }
  }
  return { path, db, hits, a, b, send, close, proxy }
}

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
    old.exec(`ALTER TABLE requests DROP COLUMN sessionId;
      ALTER TABLE requests DROP COLUMN inlineImageCount;
      ALTER TABLE requests DROP COLUMN inlineImageBytes;`)
  } finally { old.close() }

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

test('Messages SSE uses terminal totals including cached input and retains unknown charges', async t => {
  const { send, db } = await rig(t, { respond(res) {
    res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":4,"cache_read_input_tokens":10}}}\r\n\r\n')
    res.write('data: {"type":"message_delta","usage":{"output_tokens":7}}\n')
    res.end('\ndata: {"type":"message_stop"}\n\n')
  } })
  assert.match((await send('stream', undefined, { stream: true })).text, /message_stop/)
  assert.equal(db.summary().committed, 28)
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
