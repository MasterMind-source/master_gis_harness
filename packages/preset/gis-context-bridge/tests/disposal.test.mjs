import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Discovery, { discoveryToolName } from '@deepseek-ai/dsh-gis-agent-tool-discovery'
import Tools from '@deepseek-ai/dsh-tools'
import * as bridge from '../src/index.ts'

async function fixture(t, pause) {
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
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined })
  ctx.provide('skills', { async snapshot({ signal }) {
    signal.addEventListener('abort', () => cancelled.resolve(signal.reason), { once: true })
    if (pause === 'read') throw await cancelled.promise
    return { complete: true, skills: [] }
  } })
  ctx.provide('systemPrompt', { tools() {}, section: () => () => {} })
  ctx.provide('sessionProjections', { async register() {} })
  for (const name of ['sessions', 'sandboxPolicy', 'workspaceFiles', 'gisAgentContext', 'gisPluginActivation', 'loader']) {
    ctx.provide(name, {})
  }
  const aggregate = t.mock.fn()
  ctx.provide('gisPluginCatalog', { runtimeAggregate: aggregate })
  await ctx.plugin(Tools)
  const discovery = ctx.plugin(Discovery, { labels: [] })
  await discovery
  await ctx.plugin(bridge, { profile, doctorSnapshot, modelSkillAllowlist: [], workspaceRoot: cwd })
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({ agent, signal })
  t.after(() => toolSet.dispose())
  const tool = ctx.tools.get(discoveryToolName, agent, toolSet)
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
  const request = tool.execute({}, { agent, toolSet, signal })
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
