import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import Discovery, { discoveryToolName } from '@deepseek-ai/dsh-gis-agent-tool-discovery'
import Catalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import { getGisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import Sessions from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'
import { capabilityMatrix } from '../../../../scripts/gis-doctor/matrix.mjs'
import { commitRequestState } from '../../../core/agent-loop/src/runtime-context.ts'
import { installActivation } from '../src/activation.ts'
import * as bridgePlugin from '../src/index.ts'

const catalog = ['gis-3d-analysis', 'gis-3d-modeling', 'gis-geoai-tabular-ml', 'gis-agent-plugin-creation'].map(getGisCatalogEntry)
const [analysis, modeling, geoai, authoring] = catalog
const name = analysis.tools[0]
const control = 'gis_set_active_tools'

async function fixture(t, { execute = async () => 'done', profileLoader = false } = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('sandboxPolicy', {})
  ctx.provide('sessionProjections', { async register() {} })
  await ctx.plugin(Tools)
  await ctx.plugin(AgentRegistry)
  new Activation(ctx, { schemaVersion: 1, revision: 'test', entries: catalog.map(entry => ({
    id: entry.id, requires: entry === geoai ? [authoring.id] : [], optional: [], binding: null, readiness: 'not-required',
  })) })
  const executor = new NativeToolExecutor(ctx)

  async function addAgent(id) {
    const agent = { id, session: { id } }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    const detach = ctx.agents.enter(agent)
    await ctx.agents.announce(agent, 'startup')
    return { agent, async dispose() {
      await scope.dispose()
      detach()
    } }
  }

  const existing = await addAgent('existing')
  const { agent } = existing
  const imports = []
  const children = []
  const routeDenied = new Set()
  const revoked = new Set()
  const grants = new Set()
  ctx.provide('gisRoutePolicy', { revision: (id, tool) => routeDenied.has(`${id}:${tool}`) ? null : undefined })
  const settings = { workspaceRoot: '/workspace' }
  function resolvePlugin(specifier, entry) {
    imports.push(specifier)
    assert.equal(specifier, entry.moduleSpecifier)
    return { inject: ['tools'], apply(plugin, config) {
      assert.deepEqual(config, settings)
      children.push(plugin.fiber)
      for (const tool of entry.tools) plugin.effect(() => plugin.tools.register({
        name: tool, description: tool, parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute,
      }))
    } }
  }
  class FixtureLoader extends Loader {
    async import(specifier) {
      return { default: resolvePlugin(specifier, catalog.find(entry => entry.moduleSpecifier === specifier)) }
    }
  }
  await ctx.plugin(FixtureLoader)
  const config = {
    pluginConfigs: Object.fromEntries(catalog.map(entry => [entry.id, settings])),
    isRevoked: (_agent, entry) => revoked.has(entry.id),
    hasSeparateAuthorization: (owner, entry) => grants.has(`${owner.id}:${entry.id}`),
    ...profileLoader ? {} : { resolvePlugin: async (specifier, entry) => resolvePlugin(specifier, entry) },
  }
  let readActivated
  const bridge = ctx.plugin({ inject: ['tools', 'agents', 'gisPluginActivation', 'loader'],
    apply(child) { readActivated = installActivation(child, catalog.flatMap(entry => entry.tools), config) },
  })
  await bridge
  const later = await addAgent('later')
  const step = (owner = agent) => ctx.tools.resolve({ agent: owner, signal: new AbortController().signal })
  async function run(tool, toolSet, args = {}, owner = agent) {
    const { results } = await executor.execute({ agent: owner, toolSet, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: crypto.randomUUID(), name: tool, arguments: JSON.stringify(args) }] })
    return results[0].result
  }
  const select = async (names, toolSet, owner) => (await run(control, toolSet, { names }, owner)).value
  return { ctx, existing, later, agent, bridge, imports, children, routeDenied, revoked, grants, step, run, select, readActivated }
}

test('the full selection mounts catalog tools for the next step of the selecting Agent', async t => {
  const { ctx, agent, later, imports, step, run, select } = await fixture(t, { profileLoader: true })
  const names = [name, modeling.tools[0]].sort()
  const before = await step()
  assert.ok(names.every(tool => before.registration(tool) === undefined))
  assert.deepEqual(imports, [])
  assert.deepEqual(await select(names.toReversed(), before), { status: 'STAGED', active: names })
  assert.deepEqual(imports.toSorted(), [analysis.moduleSpecifier, modeling.moduleSpecifier].sort())
  assert.equal((await run(name, before)).isError, true)
  assert.equal(ctx.tools.get(name, later.agent), undefined)
  const active = await step()
  assert.ok(names.every(tool => active.exposure(tool) === 'activated'))
  assert.equal((await run(name, active)).value, 'done')
  assert.equal((await run(name, active, {}, later.agent)).isError, true)
  assert.equal(ctx.tools.get(name), undefined)
  assert.equal((await step(later.agent)).registration(name), undefined)
  assert.ok(ctx.tools.get(name, agent))
})

test('route and entry revocation deny stale calls while Host revocation drains in-flight work', async t => {
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const { ctx, agent, children, routeDenied, revoked, step, run, select, readActivated } = await fixture(t, { async execute() {
    entered.resolve()
    return finish.promise
  } })
  t.after(() => finish.resolve('done'))
  await select([name], await step())
  const active = await step()
  assert.deepEqual(readActivated(agent, active), [name])
  const running = run(name, active)
  await entered.promise
  try {
    routeDenied.add(`${agent.id}:${name}`)
    assert.match((await run(name, active)).content[0].text, /GIS route no longer authorized/u)
    assert.deepEqual(readActivated(agent, active), [])
    routeDenied.clear()
    revoked.add(analysis.id)
    assert.deepEqual(readActivated(agent, active), [])
    assert.match((await run(name, active)).content[0].text, /GIS thematic tool unavailable/u)
    const cleanup = ctx.serial('gis/revoke-thematic-tools', { agent })
    assert.equal(active.exposure(name), 'deferred')
    assert.ok(ctx.tools.get(name, agent))
    assert.equal((await run(name, active)).isError, true)
    finish.resolve('done')
    assert.equal((await running).value, 'done')
    await cleanup
    assert.equal(ctx.tools.get(name, agent), undefined)
    assert.equal(children[0].uid, null)
  } finally {
    finish.resolve('done')
    await running
  }
})

test('ordinary selection does not authorize GeoAI or developer entries', async t => {
  const { agent, later, imports, grants, step, run, select } = await fixture(t)
  assert.equal(geoai.requiresSeparateAuthorization, true)
  assert.equal(authoring.requiresSeparateAuthorization, true)
  const geoaiTool = geoai.tools[0]
  assert.deepEqual(await select([geoaiTool], await step()), { status: 'UNAVAILABLE' })
  grants.add(`${agent.id}:${geoai.id}`)
  assert.deepEqual(await select([geoaiTool], await step()), { status: 'UNAVAILABLE' })
  assert.deepEqual(imports, [])
  grants.add(`${agent.id}:${authoring.id}`)
  assert.deepEqual(await select([geoaiTool], await step(later.agent), later.agent), { status: 'UNAVAILABLE' })
  assert.deepEqual(await select([geoaiTool], await step()), { status: 'STAGED', active: [geoaiTool] })
  const active = await step()
  assert.equal((await run(geoaiTool, active)).value, 'done')
  grants.clear()
  assert.equal((await run(geoaiTool, active)).isError, true)
})

test('empty selection and teardown release tools and Agent scopes', async t => {
  const { ctx, existing, later, agent, bridge, children, step, run, select } = await fixture(t)
  await select([name], await step())
  const active = await step()
  assert.deepEqual(await select([], active), { status: 'STAGED', active: [] })
  assert.equal((await run(name, active)).isError, true)
  assert.equal(children[0].uid, null)

  await select([name], await step())
  await select([name], await step(later.agent), later.agent)
  await existing.dispose()
  assert.equal(ctx.tools.get(name, agent), undefined)
  assert.equal(children[1].uid, null)
  assert.ok(ctx.tools.get(name, later.agent))
  await bridge.dispose()
  assert.equal(ctx.tools.get(name, later.agent), undefined)
  assert.equal(children[2].uid, null)
  assert.equal(ctx.tools.get(control), undefined)
  const replacement = ctx.gisPluginActivation.createAgentMount(later.agent, { deferred: [name], isRevoked: () => false })
  await replacement.dispose()
})

const checkedAt = 1_700_000_000_000
const profile = 'gis-core'
const coreTool = 'vector.buffer'
const qgisTool = 'gis.qgis.handover'
const privateValue = '/private/worker/token-example'
const v1 = { schemaVersion: 1, observedAt: checkedAt, profiles: [{ name: profile, ready: true }] }

function degradedSnapshot() {
  const matrix = capabilityMatrix({
    platform: 'linux', mode: 'native', engine: 'docker',
    packs: ['gis-pack-foundation', 'gis-pack-qgis', 'gis-pack-geoai-dev'],
    coreReady: true, cpuRuntimeReady: true, nativeSandboxReady: true,
    qgisReady: false, gpuReady: false, authoringAuthorized: true,
  })
  matrix.capabilities.qgis_cartography.affectedPacks.push(privateValue, 'gis-pack-qgis')
  matrix.capabilities.qgis_cartography.reason.message = privateValue
  matrix.capabilities.qgis_cartography.remediation = privateValue
  matrix.capabilities.geoai_gpu.reason.code = privateValue
  return { ...v1, ...matrix, privateValue }
}

async function doctorFixture(t, maxBytes = 4096) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'gis-doctor-consumer-'))
  const path = join(cwd, 'doctor.json')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  let now = checkedAt
  t.mock.method(Date, 'now', () => now)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(Sessions)
  await ctx.plugin(Tools)
  const session = ctx.sessions.create('doctor-state', { meta: { cwd } })
  const agent = { id: session.id, session }
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined, list: () => [] })
  ctx.provide('loader', { entries: () => [] })
  ctx.provide('gisPluginActivation', {})
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: cwd }) })
  ctx.provide('systemPrompt', { tools() {}, section: () => () => {} })
  ctx.provide('skills', { async snapshot() { return { complete: true, skills: [] } } })
  ctx.provide('workspaceFiles', {})
  ctx.provide('gisAgentContext', {
    limits: { maxReferences: 32, snapshotBytes: 32768 },
    async select() { return { items: [], omitted: { byteBudget: 0, unauthorized: 0 } } },
  })
  await ctx.plugin(Catalog)
  await ctx.plugin(Discovery, { labels: [] })
  await ctx.plugin(bridgePlugin, { profile, doctorSnapshot: path, workspaceRoot: cwd, maxBytes,
    candidates: async () => [], modelSkillAllowlist: [] })
  for (const name of [coreTool, qgisTool]) {
    ctx.effect(() => ctx.tools.register({ name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      async execute() { assert.fail('discovery dispatched a tool') },
    }))
  }
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({ agent, signal })
  t.after(() => toolSet.dispose())
  const tool = ctx.tools.get(discoveryToolName, agent, toolSet)
  const request = { agent, turn: 1, step: 1, signal }
  return {
    session,
    async publish(raw) {
      await writeFile(path, typeof raw === 'string' ? raw : JSON.stringify(raw))
      await utimes(path, checkedAt / 1000, checkedAt / 1000)
    },
    age(ms) { now = checkedAt + ms },
    discover(capabilities) { return tool.execute(capabilities ? { capabilities } : {}, { agent, toolSet, signal }) },
    async prepare() {
      const messages = [createUserMessage({ content: [{ type: 'text', text: 'Check available tools' }], source: { kind: 'user' } })]
      return ctx.waterfall('agent/pre-step', { ...request, messages }, async () => ({ kind: 'enter', messages }))
    },
    project() {
      const sections = ctx.waterfall('agent/request-projection', { ...request, config: {} }, () => [])
      commitRequestState(session, sections)
      return sections.find(section => section.name === 'gis-state')
    },
  }
}

test('discovery reads both Doctor versions and reports optional gaps while core stays available', async t => {
  const f = await doctorFixture(t)
  await f.publish(v1)
  const legacy = await f.discover([coreTool, qgisTool])
  assert.equal(legacy.backendReady, true)
  assert.equal(legacy.runtimeCapabilities, undefined)
  assert.deepEqual(legacy.capabilityGaps.map(gap => gap.status), ['available', 'available'])

  await f.publish(degradedSnapshot())
  const current = await f.discover([coreTool, qgisTool, 'geoai_gpu', 'geoai_cpu', 'oci_sandbox', 'dev_authoring'])
  assert.equal(current.backendReady, true)
  assert.equal(current.capabilityGaps[0].status, 'available')
  assert.equal(current.runtimeCapabilities.core_vector_table.status, 'ready')
  const [, qgis, gpu, cpu, oci, dev] = current.capabilityGaps
  assert.equal(qgis.reason, 'backend-unready')
  assert.equal(qgis.runtime.status, 'degraded')
  assert.equal(qgis.runtime.reasonCode, 'QGIS_RUNTIME_UNAVAILABLE')
  assert.match(qgis.runtime.remediation, /Install the supported QGIS/u)
  assert.equal(qgis.runtime.affectedPacks.filter(pack => pack === 'gis-pack-qgis').length, 1)
  assert.equal(gpu.runtime.status, 'degraded')
  assert.equal(gpu.runtime.reasonCode, 'UNKNOWN')
  assert.equal(cpu.runtime.status, 'ready')
  assert.equal(oci.runtime.status, 'blocked')
  assert.equal(dev.runtime.status, 'ready')
  assert.ok(!JSON.stringify(current).includes(privateValue))

  const viewerOnly = degradedSnapshot()
  viewerOnly.capabilities.qgis_cartography.reason.code = 'QGIS_VIEWER_UNAVAILABLE'
  await f.publish(viewerOnly)
  const viewerGap = (await f.discover([qgisTool])).capabilityGaps[0]
  assert.equal(viewerGap.status, 'available')
  assert.match(viewerGap.runtime.remediation, /Xpra/u)

  const missingOci = { ...degradedSnapshot(), mode: 'oci' }
  missingOci.capabilities.oci_sandbox.reason.code = 'OCI_ENGINE_MISSING'
  await f.publish(missingOci)
  const blocked = await f.discover([coreTool])
  assert.equal(blocked.backendReady, false)
  assert.equal(blocked.capabilityGaps[0].runtime.tier, 'oci_sandbox')
  assert.equal(blocked.capabilityGaps[0].runtime.status, 'blocked')
})

test('Doctor snapshots expire and the size limit counts UTF-8 bytes for both versions', async t => {
  const f = await doctorFixture(t)
  for (const snapshot of [v1, degradedSnapshot()]) {
    f.age(60_000)
    const raw = JSON.stringify({ ...snapshot, detail: '汉'.repeat(20_000) })
    const exact = raw.padEnd(raw.length + 65_536 - Buffer.byteLength(raw))
    assert.equal(Buffer.byteLength(exact), 65_536)
    await f.publish(exact)
    assert.equal((await f.discover()).backendReady, true)
    f.age(60_001)
    const expired = await f.discover()
    assert.equal(expired.backendReady, null)
    assert.equal(expired.runtimeCapabilities, undefined)
    assert.equal(expired.sources.find(source => source.source === 'gis-doctor').freshness, 'expired')
    f.age(0)
    await f.publish(exact + '\n')
    assert.equal((await f.discover()).backendReady, null)
  }
})

test('request state keeps a bounded, deduplicated projection and clears expired Doctor tiers', async t => {
  const f = await doctorFixture(t, 700)
  await f.publish(degradedSnapshot())
  await f.prepare()
  const section = f.project()
  const state = JSON.parse(section.text.split('\n')[1])
  assert.equal(state.capabilities.core_vector_table.status, 'ready')
  assert.equal(state.capabilities.qgis_cartography.reasonCode, 'QGIS_RUNTIME_UNAVAILABLE')
  assert.ok(state.truncated > 0)
  assert.ok(Buffer.byteLength(JSON.stringify(section)) <= 700)
  assert.ok(!section.text.includes(privateValue))
  const applied = f.session.surface.contentGeneration
  assert.deepEqual(f.project(), section)
  assert.equal(f.session.surface.contentGeneration, applied)
  f.age(60_001)
  assert.equal(JSON.parse(f.project().text.split('\n')[1]).capabilities, undefined)
  assert.ok(f.session.surface.contentGeneration > applied)
})
