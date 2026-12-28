import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Discovery, { discoveryToolName } from '@deepseek-ai/dsh-gis-agent-tool-discovery'
import Catalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import Tools from '@deepseek-ai/dsh-tools'
import * as bridge from '../src/index.ts'

async function setup(t, { pause, doctorTtlMs, relativePath } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'gis-discovery-'))
  const ctx = new Context()
  const release = Promise.withResolvers()
  t.after(async () => {
    release.resolve()
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  const profile = 'gis-core'
  const doctorSnapshot = join(cwd, 'doctor.json')
  await writeFile(doctorSnapshot, JSON.stringify({ schemaVersion: 1, profiles: [{ name: profile, ready: true }] }))
  const agent = { id: 'agent', session: { header: { cwd } } }
  const cancelled = Promise.withResolvers()
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined, list: () => [] })
  ctx.provide('skills', { async snapshot({ signal }) {
    signal.addEventListener('abort', () => cancelled.resolve(signal.reason), { once: true })
    if (pause === 'read') throw await cancelled.promise
    return { complete: true, skills: [] }
  } })
  ctx.provide('systemPrompt', { tools() {}, section: () => () => {} })
  ctx.provide('sessionProjections', { async register() {} })
  for (const name of ['sessions', 'sandboxPolicy', 'workspaceFiles', 'gisPluginActivation', 'loader']) {
    ctx.provide(name, {})
  }
  ctx.provide('gisAgentContext', { limits: { maxReferences: 32, snapshotBytes: 32768 } })
  await ctx.plugin(Catalog)
  const aggregate = t.mock.method(ctx.gisPluginCatalog, 'runtimeAggregate')
  await ctx.plugin(Tools)
  const discovery = ctx.plugin(Discovery, { labels: [] })
  await discovery
  await ctx.plugin(bridge, { profile, doctorSnapshot: relativePath ? relative(process.cwd(), doctorSnapshot) : doctorSnapshot,
    doctorTtlMs, modelSkillAllowlist: [], workspaceRoot: cwd })
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({ agent, signal })
  t.after(() => toolSet.dispose())
  const tool = ctx.tools.get(discoveryToolName, agent, toolSet)
  const read = () => tool.execute({}, { agent, toolSet, signal })
  return { ctx, discovery, doctorSnapshot, aggregate, read, release, cancelled }
}

async function fixture(t, pause) {
  const { ctx, discovery, doctorSnapshot, aggregate, read: execute, release, cancelled } = await setup(t, { pause })
  const paused = Promise.withResolvers()
  const probe = await open(doctorSnapshot)
  const prototype = Object.getPrototypeOf(probe)
  await probe.close()
  const read = prototype.read
  t.mock.method(prototype, 'read', async function (...args) {
    if (pause === 'read') {
      paused.resolve(this)
      await release.promise
    } else {
      const close = this.close
      t.mock.method(this, 'close', async () => {
        paused.resolve(this)
        await release.promise
        await close.call(this)
      })
    }
    return read.apply(this, args)
  }, { times: 1 })
  const request = execute()
  const handle = await paused.promise
  const outcome = request.then(() => assert.fail('cancelled discovery returned a result'),
    reason => ({ reason, fd: handle.fd }))
  return { discovery: discovery.ctx.fiber, root: ctx.fiber, async dispose(owner) {
    const disposal = owner.dispose().then(() => handle.fd)
    const reason = await cancelled.promise
    assert.equal(reason.code, 'DISCOVERY_UNAVAILABLE')
    assert.notEqual(handle.fd, -1)
    release.resolve()
    const [fd, result] = await Promise.all([disposal, outcome])
    assert.equal(fd, -1)
    assert.equal(result.fd, -1)
    assert.equal(result.reason, reason)
    assert.equal(aggregate.mock.callCount(), 0)
  } }
}

test('discovery disposal waits for the doctor file to close after skill cancellation', async t => {
  const f = await fixture(t, 'read')
  await f.dispose(f.discovery)
})

test('root disposal during doctor close cancels discovery before it accesses inactive tools', async t => {
  const f = await fixture(t, 'close')
  await f.dispose(f.root)
})

test('discovery reads only bounded regular files for the active profile on each call', async t => {
  const { doctorSnapshot: path, read } = await setup(t)
  const row = { name: 'gis-core', ready: true }
  const valid = JSON.stringify({ schemaVersion: 1, profiles: [row] })
  await writeFile(path, valid.padEnd(65536))
  assert.equal((await read()).backendReady, true)
  for (const invalid of [
    valid.padEnd(65537), '', '{', valid.replace('gis-core', 'gis-terrain-hydro'),
    JSON.stringify({ schemaVersion: 2, profiles: [row] }),
    JSON.stringify({ schemaVersion: 1, profiles: [row, { ...row, ready: false }] }),
    JSON.stringify({ schemaVersion: 1, observedAt: Date.now() + 60_000, profiles: [row] }),
  ]) {
    await writeFile(path, invalid)
    assert.equal((await read()).backendReady, null)
  }
  await rm(path)
  assert.equal((await read()).backendReady, null)
  await mkdir(path)
  assert.equal((await read()).backendReady, null)
  await rm(path, { recursive: true })
  if (process.platform !== 'win32') {
    await writeFile(path + '.target', valid)
    await symlink(path + '.target', path)
    assert.equal((await read()).backendReady, null)
  }
  const relativeReport = await setup(t, { relativePath: true })
  assert.equal((await relativeReport.read()).backendReady, null)
})

test('an open handle cannot keep a withdrawn report available to discovery', async t => {
  const { doctorSnapshot, read } = await setup(t)
  const probe = await open(doctorSnapshot)
  const prototype = Object.getPrototypeOf(probe)
  await probe.close()
  const original = prototype.read
  t.mock.method(prototype, 'read', async function (...args) {
    const result = await original.apply(this, args)
    await rm(doctorSnapshot)
    return result
  }, { times: 1 })
  assert.equal((await read()).backendReady, null)
})

test('discovery leaves an expired one-minute observation unavailable across repeated reads', async t => {
  const { doctorSnapshot, read } = await setup(t)
  const observedAt = Date.now() - 61_000
  await writeFile(doctorSnapshot, JSON.stringify({
    schemaVersion: 1, observedAt, profiles: [{ name: 'gis-core', ready: true }],
  }))
  for (const result of [await read(), await read()]) {
    assert.equal(result.backendReady, null)
    assert.deepEqual(result.sources.find(item => item.source === 'gis-doctor'), {
      source: 'gis-doctor', observedAt, ttlMs: 60_000, freshness: 'expired',
    })
  }
})

test('a v2 launcher report limits freshness even when the profile allows an older observation', async t => {
  const { doctorSnapshot, read } = await setup(t, { doctorTtlMs: 900_000 })
  const core = { status: 'ready', affectedPacks: [], reason: { code: 'READY' } }
  const unselected = { status: 'degraded', affectedPacks: [], reason: { code: 'PACK_NOT_SELECTED' } }
  const observedAt = Date.now() - 61_000
  await writeFile(doctorSnapshot, JSON.stringify({
    schemaVersion: 2, observedAt, ttlMs: 60_000, mode: 'native', profiles: [{ name: 'gis-core', ready: true }],
    capabilities: { core_vector_table: core, qgis_cartography: unselected, geoai_cpu: unselected, geoai_gpu: unselected,
      oci_sandbox: { ...unselected, reason: { code: 'OCI_NOT_PROBED' } }, dev_authoring: unselected },
  }))
  const result = await read()
  assert.equal(result.backendReady, null)
  assert.deepEqual(result.sources.find(item => item.source === 'gis-doctor'), {
    source: 'gis-doctor', observedAt, ttlMs: 60_000, freshness: 'expired',
  })
})

test('a new file timestamp cannot extend a check beyond the fifteen-minute limit', async t => {
  const { doctorSnapshot: path, read } = await setup(t, { doctorTtlMs: 3_600_000 })
  const publish = (observedAt, ready) => writeFile(path, JSON.stringify({
    schemaVersion: 1, observedAt, profiles: [{ name: 'gis-core', ready }],
  }))
  const checked = Date.now() - 16 * 60_000
  await publish(checked, true)
  const before = await stat(path)
  const result = await read()
  assert.equal(result.backendReady, null)
  assert.deepEqual(result.sources.find(item => item.source === 'gis-doctor'), {
    source: 'gis-doctor', observedAt: checked, ttlMs: 900_000, freshness: 'expired',
  })
  assert.equal((await read()).backendReady, null)
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs)
  await publish(Date.now(), false)
  assert.equal((await read()).backendReady, false)
})
