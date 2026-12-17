import { test } from 'node:test'
import fs, { symlink, mkdir, rm, rename } from 'node:fs/promises'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { setup, assert, ok, failure, join, writeFile, readFile, hash, evidence } from './harness.mjs'
test('B: references preserve user annotations, versions invalidate, inputs stay unchanged', async () => {
 const s = await setup()
 try {
  await s.files(); const before = hash(await readFile(join(s.root, 'points.geojson')))
  const ref = ok(await s.call('reference', { path: 'points.geojson', layer: 'explicit-layer', metadata: { label: 'Survey input', note: 'User supplied; unverified' } })).ref
  const resolved = ok(await s.call('resolve', { ref }))
  assert.deepEqual(resolved.ref, ref); assert.equal(resolved.absolutePath, join(s.root, 'points.geojson'))
  assert.equal(hash(await readFile(resolved.absolutePath)), before)
  failure(await s.call('resolve', { ref: { ...ref, version: 'wrong' } }), 'WORKSPACE_STALE')
  await rename(join(s.root, 'points.geojson'), join(s.root, 'old.geojson')); await writeFile(join(s.root, 'points.geojson'), 'replacement')
  failure(await s.call('resolve', { ref }), 'WORKSPACE_STALE')
  await rm(join(s.root, 'points.geojson')); failure(await s.call('resolve', { ref }), 'WORKSPACE_MISSING')
  assert.equal(hash(await readFile(join(s.root, 'old.geojson'))), before)
  await evidence('B-functional.json', { ref, resolved, inputHash: before })
 } finally { await s.cleanup() }
})
test('B: hierarchy, version-bound pagination, omitted links, invalid requests', async () => {
 const s = await setup()
 try {
  await s.files(); await mkdir(join(s.root, 'nested')); await writeFile(join(s.root, 'z.txt'), 'z')
  const page = ok(await s.call('discover', { path: '.' })); assert.equal(page.returned, 2); assert.equal(page.truncated, true)
  const next = ok(await s.call('discover', { path: '.', offset: page.nextOffset, version: page.version })); assert.equal(next.returned, 2); assert.equal(next.truncated, false)
  failure(await s.call('discover', { path: '.', offset: 1 }), 'WORKSPACE_INPUT')
  await writeFile(join(s.root, 'new.txt'), 'new'); failure(await s.call('discover', { path: '.', offset: 2, version: page.version }), 'WORKSPACE_STALE')
  for (const args of [{ path: '.', offset: -1 }, { path: '.', offset: 1.1 }, { path: '.', evil: true }, { path: '' }, { path: '.', offset: 1000001 }]) failure(await s.call('discover', args))
  for (const args of [{ path: 'points.geojson', layer: '' }, { path: 'points.geojson', metadata: { label: 'x'.repeat(513) } }, { path: 'points.geojson', metadata: { trust: 'verified' } }]) failure(await s.call('reference', args))
  failure(await s.call('reference', { path: 'nested' }), 'WORKSPACE_KIND')
  failure(await s.call('discover', { path: 'points.geojson' }), 'WORKSPACE_KIND')
 } finally { await s.cleanup() }
})
test('B: cross-session, traversal, URIs, symlink escapes, revoked authority and readonly policy', async () => {
 const s = await setup()
 try {
  await s.files(); await writeFile(join(s.outside, 'secret.geojson'), 'secret')
  await symlink(s.outside, join(s.root, 'escape')); await symlink(join(s.outside, 'secret.geojson'), join(s.root, 'secret.geojson')); await symlink(join(s.root, 'points.geojson'), join(s.root, 'alias.geojson'))
  for (const path of ['../outside/secret.geojson', join(s.outside, 'secret.geojson'), '%2e%2e/outside/secret.geojson', 'a/../../secret.geojson', 'file:///etc/hosts', 'escape/secret.geojson', 'secret.geojson', 'alias.geojson', ['a', '..', 'secret.geojson'].join(String.fromCharCode(92)), 'dsh-resource://file/absolute/etc/hosts']) {
   failure(await s.call('reference', { path }), 'WORKSPACE_UNAUTHORIZED')
   failure(await s.call('initializeDirectory', { path }), 'WORKSPACE_UNAUTHORIZED')
  }
  failure(await s.call('discover', { path: 'escape' }), 'WORKSPACE_UNAUTHORIZED')
  const first = ok(await s.call('discover', { path: '.' }))
  const secondPage = ok(await s.call('discover', { path: '.', offset: first.nextOffset, version: first.version }))
  const last = ok(await s.call('discover', { path: '.', offset: secondPage.nextOffset, version: first.version }))
  assert.equal(first.omitted + secondPage.omitted + last.omitted, 3)
  assert.deepEqual([...first.entries, ...secondPage.entries, ...last.entries].map(x => x.name).sort(), ['elevation.tif', 'points.geojson'])
  const ref = ok(await s.call('reference', { path: 'points.geojson' })).ref
  const second = s.ctx.sessions.create(undefined, { meta: { cwd: s.root } })
  failure(await s.call('resolve', { ref }, { agent: { id: second.id, session: second, ctx: s.ctx } }), 'WORKSPACE_UNAUTHORIZED')
  failure(await s.call('resolve', { ref: { ...ref, uri: ref.uri + '?ignored=true' } }), 'WORKSPACE_UNAUTHORIZED')
  failure(await s.call('reference', { path: 'points.geojson' }, { agent: undefined }), 'WORKSPACE_UNAUTHORIZED')
  const missing = s.ctx.sessions.create()
  failure(await s.call('discover', { path: '.' }, { agent: { id: missing.id, session: missing, ctx: s.ctx } }), 'WORKSPACE_ROOT')
  const vanished = s.ctx.sessions.create(undefined, { meta: { cwd: join(s.temporary, 'missing') } })
  failure(await s.call('discover', { path: '.' }, { agent: { id: vanished.id, session: vanished, ctx: s.ctx } }), 'WORKSPACE_ROOT')
  const detached = s.ctx.sessions.prepare(undefined, { meta: { cwd: s.root } })
  failure(await s.call('resolve', { ref }, { agent: { id: detached.id, session: detached, ctx: s.ctx } }), 'WORKSPACE_UNAUTHORIZED')
  setSandboxMode(s.session, 'read-only')
  ok(await s.call('discover', { path: '.' })); ok(await s.call('resolve', { ref }))
  failure(await s.call('initializeDirectory', { path: 'denied/subdir' }), 'WORKSPACE_UNAUTHORIZED')
  await assert.rejects(readFile(join(s.root, 'denied/subdir/README.md')), { code: 'ENOENT' })
  assert.equal(await readFile(join(s.outside, 'secret.geojson'), 'utf8'), 'secret')
 } finally { await s.cleanup() }
})
test('B: atomic no overwrite, concurrency, cancellation, disposal, backend refusal', async () => {
 const s = await setup()
 try {
  const pair = await Promise.all([s.call('initializeDirectory', { path: 'organized' }), s.call('initializeDirectory', { path: 'organized' })])
  assert.equal(pair.filter(x => !x.isError).length, 1); failure(pair.find(x => x.isError), 'WORKSPACE_ALREADY_EXISTS')
  const before = await readFile(join(s.root, 'organized/README.md'), 'utf8')
  failure(await s.call('initializeDirectory', { path: 'organized' }), 'WORKSPACE_ALREADY_EXISTS')
  assert.equal(await readFile(join(s.root, 'organized/README.md'), 'utf8'), before)
  failure(await s.call('initializeDirectory', { path: 'cancelled' }, { signal: AbortSignal.abort() }))
  await assert.rejects(readFile(join(s.root, 'cancelled/README.md')), { code: 'ENOENT' })
  await s.fiber.dispose(); assert.equal(s.ctx.tools.schemas().length, 0); failure(await s.call('discover', { path: '.' }))
 } finally { await s.cleanup() }
 const t = await setup('workspace-write', {}, LocalFileSystem, false)
 try {
  const Plugin = await import('../lib/index.js')
  await assert.rejects(async () => { await t.ctx.plugin(Plugin) }, /WORKSPACE_BACKEND/)
 } finally { await t.cleanup() }
})
test('B: in-flight disposal aborts and joins calls; configured timeout aborts native IO', async () => {
 const s = await setup()
 let release
 try {
  const entered = Promise.withResolvers(), aborted = Promise.withResolvers(), gate = Promise.withResolvers()
  release = gate.resolve
  s.ctx.fs.stat = async (_target, signal) => {
   entered.resolve()
   try {
    await new Promise((resolve, reject) => {
     const stop = () => { aborted.resolve(); gate.promise.then(() => reject(signal.reason)) }
     if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true })
    })
   } finally { await gate.promise }
  }
  const operation = s.call('discover', { path: '.' })
  await entered.promise
  let disposed = false
  const disposal = (async () => { await s.fiber.dispose(); disposed = true })()
  await aborted.promise
  assert.equal(disposed, false)
  release()
  await disposal
  failure(await operation, 'WORKSPACE_CANCELLED')
  assert.equal(s.ctx.tools.schemas().length, 0)
 } finally { if (release) release(); await s.cleanup() }
 const t = await setup('workspace-write', { timeoutMs: 10 })
 try {
  t.ctx.fs.stat = async (_target, signal) => {
   await new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true })
   })
  }
  const keepAlive = setInterval(() => {}, 1000)
  try { failure(await t.call('discover', { path: '.' }), 'WORKSPACE_CANCELLED') }
  finally { clearInterval(keepAlive) }
 } finally { await t.cleanup() }
})

test('B: a page consumes only skipped names, its own positions and one lookahead', async t => {
 const s = await setup()
 try {
  await s.files()
  const { version } = ok(await s.call('discover', { path: '.' }))
  let reads = 0, closed = false
  s.ctx.fs.listDir = () => assert.fail('unbounded listDir')
  t.mock.method(fs, 'opendir', async () => (async function* () {
   try {
    for (const name of ['missing', 'points.geojson', 'elevation.tif']) {
     reads++
     yield { name }
    }
    assert.fail('read beyond lookahead')
   } finally { closed = true }
  })())
  const page = ok(await s.call('discover', { path: '.', offset: 1, version, limit: 1 }))
  assert.equal(reads, 3)
  assert.equal(closed, true)
  assert.equal(page.nextOffset, 2)
  assert.equal(page.total, null)
  assert.equal(page.omitted, 0)
  assert.equal(page.entries[0].name, 'points.geojson')
 } finally { await s.cleanup() }
})

test('B: a million skipped names never produce an unusable continuation', async t => {
 const s = await setup('workspace-write', { maxEntries: 50 })
 try {
  await s.files()
  const { version } = ok(await s.call('discover', { path: '.' }))
  let reads
  t.mock.method(fs, 'opendir', async () => (async function* () {
   const child = { name: 'points.geojson' }
   reads = 0
   while (++reads <= 1_000_051) yield child
   assert.fail('read beyond the maximum page')
  })())
  for (const [offset, limit, expected] of [[999_999, 1, 1_000_000], [999_999, 2, null], [1_000_000, undefined, null]]) {
   const page = ok(await s.call('discover', { path: '.', offset, limit, version }))
   assert.equal(page.truncated, true)
   assert.equal(page.nextOffset, expected)
   assert.equal(page.returned, limit ?? 50)
   assert.equal(reads, offset + page.returned + 1)
  }
 } finally { await s.cleanup() }
})

test('B: a directory change during streaming invalidates the page', async t => {
 const s = await setup()
 try {
  t.mock.method(fs, 'opendir', async () => (async function* () {
   await writeFile(join(s.root, 'new.csv'), 'x,y')
   yield { name: 'new.csv' }
  })())
  failure(await s.call('discover', { path: '.' }), 'WORKSPACE_STALE')
 } finally { await s.cleanup() }
})
