/** Provider composition and approval ordering for the native dataset tool. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { boot } from '../../../boot/app-boot/lib/index.js'

const toolName = 'gis_public_dataset_download'
const target = { url: 'https://datasets.example.org/observations', relativePath: 'inputs/observations.csv' }
const data = Buffer.from('city,value\n杭州,4\n')
const linux = { skip: process.platform !== 'linux' }

async function workbench(t, { enabled = true, approval = true, policy = 'ask', mode = 'workspace-write' } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gis-dataset-tool-')))
  let ctx
  t.after(async () => {
    try { await ctx?.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const row = (path, config) => ({
    id: path.split('/').at(-1),
    name: new URL(`../../../${path}/lib/index.js`, import.meta.url).href,
    required: true, config,
  })
  const rows = [
    row('core/session'), row('session/session-projection'), row('core/system-prompt'), row('core/tools'),
    row('core/tool-executor-native'), row('sandbox/sandbox-policy', { mode, workspaceRoot: root }),
  ]
  if (approval) rows.push({
    id: 'user-approval', name: import.meta.resolve('@deepseek-ai/dsh-user-approval/src/index.ts'), required: true, config: { policy },
  })
  rows.push({
    id: 'gis-workbench-policy', name: new URL('../src/index.ts', import.meta.url).href, required: true,
    config: { workspaceRoot: root, ...(enabled && { publicDatasetDownload: { timeoutMs: 5000 } }) },
  })
  const config = join(root, 'cordis.yml')
  await writeFile(config, JSON.stringify(rows))
  ctx = await boot('dataset-tool-fixture', config)
  const session = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
  const agent = { session, id: session.id, ctx }
  session.append('turn/start', { turn: 1 })
  let nextCall = 0
  const call = async (input = target, signal = new AbortController().signal) => {
    const id = `dataset-${++nextCall}`
    const { results } = await ctx.tools.execute({
      agent, signal, calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
    })
    return results[0].result
  }
  return { ctx, root, workspace, session, call }
}

function transport(t, { onLookup = () => [{ address: '8.8.8.8', family: 4 }] } = {}) {
  const lookup = t.mock.method(dns, 'lookup', async () => onLookup())
  const request = t.mock.method(https, 'request', (_options, receive) => {
    const client = new EventEmitter()
    client.end = () => {
      const response = Readable.from([data])
      response.complete = true
      response.statusCode = 200
      response.headers = { 'content-type': 'text/csv', 'content-length': String(data.length) }
      receive(response)
    }
    return client
  })
  syncBuiltinESMExports()
  t.after(() => {
    request.mock.restore()
    lookup.mock.restore()
    syncBuiltinESMExports()
  })
  return { lookup, request }
}

function assertNoFetch({ lookup, request }) {
  assert.equal(lookup.mock.callCount(), 0)
  assert.equal(request.mock.callCount(), 0)
}

test('the opted-in tool publishes a closed schema until its plugin unloads', async t => {
  const { ctx } = await workbench(t)
  const { parameters } = ctx.tools.schemas().find(tool => tool.name === toolName)
  assert.equal(parameters.type, 'object')
  assert.equal(parameters.additionalProperties, false)
  assert.deepEqual(parameters.required, ['url', 'relativePath'])
  assert.deepEqual(Object.keys(parameters.properties), ['url', 'relativePath', 'maxBytes', 'reason'])
  assert.deepEqual(parameters.properties.maxBytes, { type: 'integer', minimum: 1, maximum: 8_388_608, default: 8_388_608 })
  const policy = [...ctx.loader.entries()].find(entry => entry.options.id === 'gis-workbench-policy')
  await policy.fiber.dispose()
  assert.equal(ctx.tools.schemas().some(tool => tool.name === toolName), false)
})

test('the dataset tool is absent without the preset opt-in', async t => {
  const { ctx } = await workbench(t, { enabled: false })
  assert.equal(ctx.tools.schemas().some(tool => tool.name === toolName), false)
})

test('unloading the preset waits for publication and rollback to finish', linux, async t => {
  const { ctx, workspace, call } = await workbench(t)
  transport(t)
  const cancelled = Promise.withResolvers()
  ctx.on('approval/request', ({ signal }) => {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    return 'allowed-once'
  })

  const published = Promise.withResolvers()
  const finishLink = Promise.withResolvers()
  const rollingBack = Promise.withResolvers()
  const finishUnlink = Promise.withResolvers()
  const { link, unlink } = fs
  const sidecar = `${basename(target.relativePath)}.provenance.json`
  const publish = t.mock.method(fs, 'link', async (source, destination) => {
    await link(source, destination)
    if (basename(destination) === sidecar) {
      published.resolve()
      await finishLink.promise
    }
  })
  const retract = t.mock.method(fs, 'unlink', async path => {
    if (basename(path) === sidecar) {
      rollingBack.resolve()
      await finishUnlink.promise
    }
    await unlink(path)
  })
  syncBuiltinESMExports()
  t.after(() => {
    publish.mock.restore()
    retract.mock.restore()
    syncBuiltinESMExports()
  })

  const policy = [...ctx.loader.entries()].find(entry => entry.options.id === 'gis-workbench-policy')
  const pending = call()
  const reached = phase => Promise.race([phase.promise, pending.then(() => assert.fail('download settled before the filesystem barrier'))])
  let disposal
  let disposed = false
  try {
    await reached(published)
    disposal = Promise.resolve(policy.fiber.dispose()).then(() => { disposed = true })
    await cancelled.promise
    await setImmediate()
    assert.equal(disposed, false, 'disposal completed during publication')
    finishLink.resolve()
    await reached(rollingBack)
    await setImmediate()
    assert.equal(disposed, false, 'disposal completed during rollback')
  } finally {
    finishLink.resolve()
    finishUnlink.resolve()
    await Promise.all([pending, disposal])
  }
  assert.equal((await pending).isError, true)
  assert.equal(disposed, true)
  const parent = dirname(target.relativePath)
  assert.deepEqual(await readdir(workspace), [parent])
  assert.deepEqual(await readdir(join(workspace, parent)), [])
})

test('one-time approval in the native pipeline publishes the dataset and its metadata sidecar', linux, async t => {
  const { ctx, root, workspace, session, call } = await workbench(t)
  const network = transport(t)
  const answer = t.mock.fn(request => {
    assertNoFetch(network)
    assert.equal(request.toolName, toolName)
    assert.equal(request.callId, 'dataset-1')
    assert.ok(request.signal instanceof AbortSignal)
    assert.match(request.reason, /https:\/\/datasets\.example\.org\/observations/)
    assert.match(request.reason, /inputs\/observations\.csv/)
    assert.match(request.reason, /up to 1024 bytes/)
    assert.match(request.reason, /Prepare a chart/)
    return 'allowed-once'
  })
  ctx.on('approval/request', answer)
  const result = await call({ ...target, maxBytes: 1024, reason: 'Prepare a chart' })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(answer.mock.callCount(), 1)
  assert.equal(network.lookup.mock.callCount(), 1)
  assert.equal(network.request.mock.callCount(), 1)
  assert.deepEqual(JSON.parse(result.content[0].text), result.value)
  const { provenancePath, ...metadata } = result.value
  assert.deepEqual(metadata, {
    schema: 'gis-harness/public-dataset-provenance@1.0',
    relativePath: target.relativePath, sourceUrl: target.url, finalUrl: target.url,
    sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length,
    contentType: 'text/csv', fetchedAt: new Date(metadata.fetchedAt).toISOString(),
  })
  assert.equal(provenancePath, `${target.relativePath}.provenance.json`)
  assert.deepEqual(await readFile(join(workspace, target.relativePath)), data)
  assert.deepEqual(JSON.parse(await readFile(join(workspace, provenancePath), 'utf8')), metadata)
  assert.deepEqual((await readdir(root)).sort(), ['cordis.yml', 'workspace'])
  const decisions = session.snapshotEvents().filter(event => event.type === 'approval/decided')
  assert.deepEqual(decisions.map(event => event.data.outcome), ['allowed-once'])
})

test('only a policy refusal tells the caller to stop retrying the download', async t => {
  const { ctx, workspace, session, call } = await workbench(t, { policy: 'never' })
  const network = transport(t)
  const answer = t.mock.fn(async () => 'rejected')
  ctx.on('approval/request', answer)
  const blocked = await call()
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error.info.code, 'PERMISSION_DENIED')
  assert.match(blocked.content[0].text, /停止重试.*workspace-write \/ ask/u)
  assert.match(blocked.content[0].text, /Stop retrying.*workspace-write \/ ask/u)
  assert.equal(answer.mock.callCount(), 0)
  session.append('approval/policy', { policy: 'ask' })
  const rejected = await call()
  assert.equal(rejected.error.info.code, 'PERMISSION_DENIED')
  assert.doesNotMatch(rejected.content[0].text, /workspace-write|never/u)
  assert.equal(answer.mock.callCount(), 1)
  assert.deepEqual(session.snapshotEvents().filter(e => e.type === 'approval/decided').map(e => e.data.outcome),
    ['rejected', 'rejected'])
  assertNoFetch(network)
  assert.deepEqual(await readdir(workspace), [])
})

test('every non-grant from a request-only service refuses before DNS or HTTPS', async t => {
  const { ctx, workspace, call } = await workbench(t, { approval: false })
  const network = transport(t)
  const ask = t.mock.fn()
  ctx.provide('approval', { request: ask })
  const outcomes = ['denied', 'rejected', 'cancelled', 'unavailable', 'timeout', 'allowed-always', undefined, true]
  for (const outcome of outcomes) {
    ask.mock.mockImplementation(async () => outcome)
    const result = await call()
    assert.equal(result.isError, true, String(outcome))
    assert.equal(result.error.info.code, 'PERMISSION_DENIED', String(outcome))
  }
  assert.equal(ask.mock.callCount(), outcomes.length)
  assertNoFetch(network)
  assert.deepEqual(await readdir(workspace), [])
})

test('a missing approval service fails closed before DNS or HTTPS', async t => {
  const { workspace, call } = await workbench(t, { approval: false })
  const network = transport(t)
  const result = await call()
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'PERMISSION_DENIED')
  assertNoFetch(network)
  assert.deepEqual(await readdir(workspace), [])
})

test('malformed arguments fail before the approval request', async t => {
  const { ctx, workspace, call } = await workbench(t)
  const network = transport(t)
  const ask = t.mock.method(ctx.get('approval'), 'requestDetailed', async () => ({ outcome: 'allowed-once' }))
  for (const invalid of [
    { url: 'http://datasets.example.org/a.csv' }, { url: 'not a URL' },
    { url: 'https://user:secret@datasets.example.org/a.csv' },
    { relativePath: 'inputs/executable.sh' }, { relativePath: 'inputs/../escape.csv' },
    { relativePath: '/absolute.csv' }, { maxBytes: 8_388_609 }, { maxBytes: 0 }, { maxBytes: 1.5 },
    { allowAlways: true },
  ]) {
    const result = await call({ ...target, ...invalid })
    assert.equal(result.isError, true, JSON.stringify(invalid))
    assert.equal(result.error.info.code, 'INVALID_INPUT')
  }
  assert.equal(ask.mock.callCount(), 0)
  assertNoFetch(network)
  assert.deepEqual(await readdir(workspace), [])
})

test('a symbolic link in the target path fails before the approval request', linux, async t => {
  const { ctx, root, workspace, call } = await workbench(t)
  const network = transport(t)
  const ask = t.mock.method(ctx.get('approval'), 'requestDetailed', async () => ({ outcome: 'allowed-once' }))
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(workspace, 'inputs'))
  const result = await call()
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'INVALID_INPUT')
  assert.equal(ask.mock.callCount(), 0)
  assertNoFetch(network)
  assert.deepEqual(await readdir(outside), [])
})

test('read-only Session policy refuses before the approval request', async t => {
  const { ctx, call } = await workbench(t, { mode: 'read-only' })
  const network = transport(t)
  const ask = t.mock.method(ctx.get('approval'), 'requestDetailed', async () => ({ outcome: 'allowed-once' }))
  const result = await call()
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /writable Session workspace/)
  assert.equal(ask.mock.callCount(), 0)
  assertNoFetch(network)
})

test('caller cancellation withdraws approval and ignores a late one-time grant', async t => {
  const { ctx, workspace, session, call } = await workbench(t)
  const network = transport(t)
  const controller = new AbortController()
  const asked = Promise.withResolvers()
  const answer = Promise.withResolvers()
  ctx.on('approval/request', request => {
    asked.resolve(request)
    return answer.promise
  })
  const pending = call(target, controller.signal)
  const request = await asked.promise
  controller.abort()
  assert.equal(request.signal.aborted, true)
  const result = await pending
  assert.equal(result.isError, true)
  answer.resolve('allowed-once')
  assertNoFetch(network)
  assert.deepEqual(await readdir(workspace), [])
  const decisions = session.snapshotEvents().filter(event => event.type === 'approval/decided')
  assert.deepEqual(decisions.map(event => event.data.outcome), ['cancelled'])
})

test('caller cancellation stops a download already waiting for DNS', linux, async t => {
  const { ctx, workspace, call } = await workbench(t)
  const started = Promise.withResolvers()
  const records = Promise.withResolvers()
  const network = transport(t, { onLookup: () => {
    started.resolve()
    return records.promise
  } })
  ctx.on('approval/request', () => 'allowed-once')
  const controller = new AbortController()
  const pending = call(target, controller.signal)
  await started.promise
  controller.abort()
  const result = await pending
  assert.equal(result.isError, true)
  records.resolve([{ address: '8.8.8.8', family: 4 }])
  assert.equal(network.lookup.mock.callCount(), 1)
  assert.equal(network.request.mock.callCount(), 0)
  assert.deepEqual(await readdir(workspace), [])
})
