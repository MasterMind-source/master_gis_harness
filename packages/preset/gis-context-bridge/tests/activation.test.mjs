import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { launcherPatch } from '../../../gis/bundle-manifest/compile.mjs'
import { compilePacks, compose } from '../../../gis/bundle-manifest/packs.mjs'
import profiles from '../../../gis/bundle-manifest/profiles.json' with { type: 'json' }
import Activation from '../../../gis/plugin-activation/src/index.ts'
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
import { ReactLoopAgent } from '../../../core/agent-loop/src/agent.ts'
import { commitRequestState } from '../../../core/agent-loop/src/runtime-context.ts'
import { installActivation } from '../src/activation.ts'
import { FreezeClient } from '../../../gis/launcher-core/src/bridge.ts'
import { attachFreezeControl, createFreezeControl } from '../src/freeze-control.ts'
import * as bridgePlugin from '../src/index.ts'

const catalog = ['gis-3d-analysis', 'gis-3d-modeling', 'gis-geoai-tabular-ml', 'gis-agent-plugin-creation'].map(getGisCatalogEntry)
const [analysis, modeling, geoai, authoring] = catalog
const name = analysis.tools[0]
const control = 'gis_set_active_tools'

async function fixture(t, { execute = async () => 'done', profileLoader = false, beforeLoad, deployment } = {}) {
  const entries = deployment ? Object.keys(deployment.configs).map(getGisCatalogEntry) : catalog
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('sandboxPolicy', {})
  if (deployment) ctx.provide('sessions', {})
  ctx.provide('sessionProjections', { async register() {} })
  await ctx.plugin(Tools)
  await ctx.plugin(AgentRegistry)
  new Activation(ctx, { schemaVersion: 1, revision: 'test', entries: entries.map(entry => ({
    id: entry.id, requires: entry === geoai ? [authoring.id] : [], optional: [], binding: null, readiness: 'not-required',
  })) })
  const executor = new NativeToolExecutor(ctx)

  async function addAgent(id) {
    const agent = { id, session: { id }, runMaintenance: assert.fail, whenIdle: async () => {} }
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
    pluginConfigs: deployment?.configs ?? Object.fromEntries(catalog.map(entry => [entry.id, settings])),
    isRevoked: (_agent, entry) => revoked.has(entry.id),
    hasSeparateAuthorization: (owner, entry) => grants.has(`${owner.id}:${entry.id}`),
    ...profileLoader ? {} : { async resolvePlugin(specifier, entry) {
      if (deployment && entry.id !== 'gis-ext-pdal') return deployment.load(entry.id)
      await beforeLoad?.(entry)
      return resolvePlugin(specifier, entry)
    } },
  }
  let readActivated
  const bridge = ctx.plugin({ inject: ['tools', 'agents', 'gisPluginActivation', 'loader'],
    apply(child) { readActivated = installActivation(child, entries.flatMap(entry => entry.tools), config) },
  })
  await bridge
  const later = await addAgent('later')
  const step = async (owner = agent) => {
    const toolSet = await ctx.tools.resolve({ agent: owner, signal: new AbortController().signal })
    await ctx.waterfall('system-prompt/assemble', {}, { agent: owner, toolSet }, async () => ({}))
    return toolSet
  }
  async function run(tool, toolSet, args = {}, owner = agent) {
    const { results } = await executor.execute({ agent: owner, toolSet, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: crypto.randomUUID(), name: tool, arguments: JSON.stringify(args) }] })
    return results[0].result
  }
  const select = async (names, toolSet, owner) => (await run(control, toolSet, { names }, owner)).value
  return { ctx, existing, later, agent, bridge, imports, children, routeDenied, revoked, grants, step, run, select, readActivated }
}

function scenarioConfigs(pack, overrides) {
  const selection = compose(compilePacks(profiles.deferredRemote), ['gis-pack-scenario-' + pack])
  const rows = launcherPatch(selection, overrides).flatMap(row => row.insert ?? [row])
  return rows.find(row => row.id === 'gis-context-bridge').config.thematicActivation.pluginConfigs
}

test('survey activation mounts the three point tools alongside a separately configured PDAL tool', async t => {
  const pdal = { workspaceRoot: '/workspace' }
  const compiled = scenarioConfigs('survey-model', { 'gis-ext-pdal': pdal })
  const configs = { 'gis-ext-pdal': pdal }
  for (const id of ['gis-pointcloud-io', 'gis-pointcloud-processing', 'gis-pointcloud-surface']) {
    assert.ok(compiled[id].workspaceRoot.expression.includes('GIS_WORKSPACE_ROOT'))
    configs[id] = { ...compiled[id], workspaceRoot: '/workspace', python: '/usr/bin/python3' }
  }
  const { step, select } = await fixture(t, { deployment: { configs,
    load: id => import(`../../../gis/${id.slice(4)}/src/index.ts`) } })
  const names = ['pointcloud.io', 'pointcloud.filter', 'gis_ext_pdal.run', 'pointcloud.surface']
  assert.deepEqual(await select(names, await step()), { status: 'STAGED', active: names.sort() })
  const after = await step()
  assert.ok(names.every(tool => after.exposure(tool) === 'activated'))
})

test('accessibility activation probes all three graph tools with the shared OCI runtime', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'network-batch-'))
  const env = { GIS_SANDBOX_MODE: 'L1_OCI', GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite') }
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key]
    process.env[key] = value
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior })
  }
  t.after(() => rm(root, { recursive: true, force: true }))
  const access = { workspaceRoot: root, runtimeRoot: '/runtime' }
  const build = { workspaceRoot: root, backendRoot: '/runtime', datasets: [{
    path: 'data/roads.gpkg', layer: 'roads', idField: 'source_id', levelField: 'road_level', directionField: 'travel_dir',
    licenseRef: 'CC0', acquiredAt: '2026-01-01T00:00:00Z', sourceUrl: 'urn:fixture', turnsStatus: 'EXPLICIT_NONE_DECLARED',
  }] }
  const compiled = scenarioConfigs('accessibility', { 'gis-network-access': access, 'gis-network-build': build })
  assert.deepEqual(compiled['gis-network-route'], compiled['gis-network-access'])
  const configs = { 'gis-network-build': build, 'gis-network-access': access, 'gis-network-route': access }
  const { step, select } = await fixture(t, { deployment: { configs,
    load: id => import(`../../../gis/${id.slice(4)}/src/index.ts`) } })
  const names = ['network.build', 'network.access', 'network.route']
  assert.deepEqual(await select(names, await step()), { status: 'STAGED', active: names.sort() })
  const after = await step()
  assert.ok(names.every(tool => after.exposure(tool) === 'activated'))
})

test('the full selection mounts catalog tools for the next step of the selecting Agent', async t => {
  const { ctx, agent, later, imports, step, run, select } = await fixture(t, { profileLoader: true })
  const names = [name, modeling.tools[0]].sort()
  const snapshot = ctx.gisThematicActivation.readSnapshot
  const before = await step()
  assert.deepEqual(snapshot(agent), { requested: [], mounted: [], admitted: [], effectTiming: 'next-turn' })
  assert.ok(names.every(tool => before.registration(tool) === undefined))
  assert.deepEqual(imports, [])
  assert.deepEqual(await select(names.toReversed(), before), { status: 'STAGED', active: names })
  assert.deepEqual(snapshot(agent), { requested: names, mounted: names, admitted: [], effectTiming: 'next-turn' })
  assert.deepEqual(imports.toSorted(), [analysis.moduleSpecifier, modeling.moduleSpecifier].sort())
  assert.equal((await run(name, before)).isError, true)
  assert.equal(ctx.tools.get(name, later.agent), undefined)
  const active = await step()
  assert.deepEqual(snapshot(agent), { requested: names, mounted: names, admitted: names, effectTiming: 'next-turn' })
  assert.deepEqual(snapshot(agent, before).admitted, [])
  assert.deepEqual(snapshot(later.agent, active), { requested: [], mounted: [], admitted: [], effectTiming: 'next-turn' })
  assert.ok(names.every(tool => active.exposure(tool) === 'activated'))
  assert.equal((await run(name, active)).value, 'done')
  assert.equal((await run(name, active, {}, later.agent)).isError, true)
  assert.equal(ctx.tools.get(name), undefined)
  assert.equal((await step(later.agent)).registration(name), undefined)
  assert.ok(ctx.tools.get(name, agent))
  active.dispose()
  assert.deepEqual(snapshot(agent).admitted, [])
})

const delivery = 'gis.delivery.export'
const immediateDelivery = {
  name: delivery, description: delivery, parameters: {}, execute: assert.fail,
  output: { schema: { type: 'string' }, render: assert.fail },
}

test('immediate delivery is idempotent and never enters the deferred mount', async t => {
  const { ctx, agent, step, select, imports, routeDenied, revoked } = await fixture(t)
  const before = await step()
  const unregister = ctx.tools.register(immediateDelivery)
  t.after(unregister)
  assert.equal((await select([delivery, name], before)).status, 'UNAVAILABLE')
  assert.deepEqual(imports, [])
  const ready = await step()
  const expected = { status: 'STAGED', active: [name], alreadyActive: [delivery] }
  assert.deepEqual(await select([delivery, name, delivery], ready), expected)
  const active = await step()
  assert.deepEqual(await select([delivery], active), expected)
  assert.equal(active.exposure(delivery), 'immediate')
  assert.deepEqual(imports, [analysis.moduleSpecifier])
  routeDenied.add(`${agent.id}:${delivery}`)
  assert.deepEqual((await select([delivery, modeling.tools[0]], active)).unavailableTools,
    [{ name: delivery, reason: 'ROUTE_DENIED' }])
  routeDenied.clear()
  revoked.add('gis-delivery-export')
  assert.equal((await select([delivery, modeling.tools[0]], active)).status, 'UNAVAILABLE')
  assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent).requested, [name])
  assert.deepEqual(await select([], active), { status: 'STAGED', active: [] })
})

test('a withdrawn immediate registration prevents a mixed commit', async t => {
  let withdraw
  const { ctx, agent, step, select } = await fixture(t, { beforeLoad: () => withdraw() })
  withdraw = ctx.tools.register(immediateDelivery)
  const result = await select([delivery, name], await step())
  assert.deepEqual(result.unavailableTools, [{ name: delivery, reason: 'UNAVAILABLE' }])
  assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent).mounted, [])
})

test('a mixed refusal reports exact names and pack ownership while preserving the live selection', async t => {
  const { ctx, agent, imports, step, run } = await fixture(t)
  const { readSnapshot } = ctx.gisThematicActivation
  const initial = await step()
  assert.equal((await run(control, initial, { names: [name] })).value.status, 'STAGED')
  const active = await step()
  const before = readSnapshot(agent)
  const outsideProfile = getGisCatalogEntry('gis-rs-app-flood').tools[0]
  const unknown = 'no_such_tool'
  const names = [modeling.tools[0], unknown, outsideProfile]

  const rejected = await run(control, active, { names })
  assert.equal(Boolean(rejected.isError), false)
  assert.deepEqual(JSON.parse(rejected.content[0].text), rejected.value)
  assert.equal(rejected.value.status, 'UNAVAILABLE')
  assert.deepEqual(rejected.value.unavailableTools, [
    { name: outsideProfile, reason: 'NOT_DEFERRED_IN_PROFILE' },
    { name: unknown, reason: 'UNKNOWN_TOOL_NAME' },
  ])
  assert.deepEqual(rejected.value.suggestedPacks, ['gis-pack-remote-sensing'])
  assert.match(rejected.value.guidance, /gis_discover_capabilities.*Retry only after correcting the full list or after availability changes/u)
  assert.deepEqual(readSnapshot(agent), before)

  const repeated = await run(control, active, { names })
  assert.deepEqual(repeated.value, rejected.value)
  assert.deepEqual(repeated.content, rejected.content)
  assert.deepEqual(imports, [analysis.moduleSpecifier])
  assert.deepEqual(readSnapshot(agent), before)
  const next = await step()
  assert.deepEqual(readSnapshot(agent), before)
  assert.equal((await run(name, next)).value, 'done')
  assert.equal(next.registration(modeling.tools[0]), undefined)

  const conversion = await run(control, next, { names: ['gis_io_convert.batch'] })
  assert.equal(conversion.value.status, 'UNAVAILABLE')
  assert.match(conversion.value.guidance, /GeoJSON or GeoPackage geometry.*schema-clean directly.*dataset\.schema_validate and dataset\.attributes\.clean/u)
  assert.deepEqual(readSnapshot(agent), before)
})

test('a route-denied name carries a reason and supplies no pack suggestion', async t => {
  const { agent, routeDenied, step, select, imports } = await fixture(t)
  const tool = getGisCatalogEntry('gis-rs-app-flood').tools[0]
  routeDenied.add(`${agent.id}:${tool}`)
  const result = await select([tool], await step())
  assert.equal(result.status, 'UNAVAILABLE')
  assert.deepEqual(result.unavailableTools, [{ name: tool, reason: 'ROUTE_DENIED' }])
  assert.deepEqual(result.suggestedPacks, [])
  assert.deepEqual(imports, [])
})

for (const [scenario, previous, requested] of [
  ['rejects both tools when one route is withdrawn', [], [name, modeling.tools[0]]],
  ['keeps the active tool when its replacement loses authorization', [modeling.tools[0]], [name]],
]) {
  test(`route revocation during loading ${scenario}`, async t => {
    const loading = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let loads = 0
    const { ctx, agent, children, routeDenied, step, run, select } = await fixture(t, { async beforeLoad() {
      if (++loads === 2) {
        loading.resolve()
        await resume.promise
      }
    } })
    if (previous.length) assert.equal((await select(previous, await step())).status, 'STAGED')
    const active = await step()
    const before = ctx.gisThematicActivation.readSnapshot(agent)
    const replacement = select(requested, active)
    try {
      await loading.promise
      routeDenied.add(`${agent.id}:${name}`)
    } finally {
      resume.resolve()
    }
    const result = await replacement
    assert.equal(result.status, 'UNAVAILABLE')
    assert.deepEqual(result.unavailableTools, [{ name, reason: 'ROUTE_DENIED' }])
    assert.deepEqual(result.suggestedPacks, [])
    assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), before)
    assert.equal(children.length, 2)
    for (const child of children.slice(previous.length)) assert.equal(child.uid, null)
    for (const tool of previous) assert.equal((await run(tool, active)).value, 'done')
    routeDenied.clear()
    const next = await step()
    assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), before)
    for (const tool of requested) assert.equal(next.registration(tool), undefined)
    for (const tool of previous) assert.equal((await run(tool, next)).value, 'done')
  })
}

test('withdrawn authorization during preparation rolls back new mounts and retains prior grants', async t => {
  const loading = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { ctx, agent, children, grants, step, run, select } = await fixture(t, { async beforeLoad(entry) {
    if (entry.id !== analysis.id) return
    loading.resolve()
    await resume.promise
  } })
  const previous = modeling.tools[0]
  const geoaiTool = geoai.tools[0]
  const dependencyGrant = `${agent.id}:${authoring.id}`
  grants.add(`${agent.id}:${geoai.id}`)
  grants.add(dependencyGrant)
  assert.deepEqual(await select([previous], await step()), { status: 'STAGED', active: [previous] })
  const active = await step()
  const before = ctx.gisThematicActivation.readSnapshot(agent)
  const replacement = select([name, geoaiTool], active)
  try {
    await loading.promise
    assert.equal(children.length, 2)
    assert.equal(ctx.tools.get(geoaiTool, agent), undefined)
    grants.delete(dependencyGrant)
  } finally {
    resume.resolve()
  }
  const result = await replacement
  assert.equal(result.status, 'UNAVAILABLE')
  assert.deepEqual(result.unavailableTools, [geoaiTool, name].map(name => ({ name, reason: 'UNAVAILABLE' })))
  assert.deepEqual(result.suggestedPacks, [])
  assert.equal(children[1].uid, null)
  assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), before)
  assert.equal((await run(previous, active)).value, 'done')
  const next = await step()
  assert.equal((await run(previous, next)).value, 'done')
  assert.equal(next.registration(geoaiTool), undefined)
  assert.equal(next.registration(name), undefined)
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
    assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), {
      requested: [name], mounted: [name], admitted: [], effectTiming: 'next-turn',
    })
    routeDenied.clear()
    revoked.add(analysis.id)
    assert.deepEqual(readActivated(agent, active), [])
    assert.match((await run(name, active)).content[0].text, /GIS thematic tool unavailable/u)
    const cleanup = ctx.serial('gis/revoke-thematic-tools', { agent })
    assert.equal(active.exposure(name), 'deferred')
    assert.ok(ctx.tools.get(name, agent))
    assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), {
      requested: [], mounted: [name], admitted: [], effectTiming: 'next-turn',
    })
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
  const denied = await select([geoaiTool], await step())
  assert.equal(denied.status, 'UNAVAILABLE')
  assert.deepEqual(denied.unavailableTools, [{ name: geoaiTool, reason: 'UNAVAILABLE' }])
  assert.deepEqual(denied.suggestedPacks, [])
  grants.add(`${agent.id}:${geoai.id}`)
  assert.deepEqual(await select([geoaiTool], await step()), denied)
  assert.deepEqual(imports, [])
  grants.add(`${agent.id}:${authoring.id}`)
  assert.deepEqual(await select([geoaiTool], await step(later.agent), later.agent), denied)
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
  assert.deepEqual(ctx.gisThematicActivation.readSnapshot(agent), {
    requested: [], mounted: [], admitted: [], effectTiming: 'next-turn',
  })
  assert.equal((await run(name, active)).isError, true)
  assert.equal((await step()).registration(name), undefined)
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
  assert.equal(ctx.get('gisThematicActivation'), undefined)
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

async function doctorFixture(t, maxBytes = 4096, list = async () => ({ entries: [] })) {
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
  const systemSections = new Map()
  ctx.provide('systemPrompt', { tools() {}, section(section) {
    systemSections.set(section.name, section)
    return () => systemSections.delete(section.name)
  } })
  ctx.provide('skills', { async snapshot() { return { complete: true, skills: [] } } })
  ctx.provide('workspaceFiles', { list })
  ctx.provide('gisAgentContext', {
    limits: { maxReferences: 32, snapshotBytes: 32768 },
    async select(_session, { candidates }) {
      return { items: candidates.map(item => ({ ...item, file: { version: '1' }, fields: [] })),
        omitted: { byteBudget: 0, unauthorized: 0 } }
    },
  })
  await ctx.plugin(Catalog)
  await ctx.plugin(Discovery, { labels: [] })
  await ctx.plugin(bridgePlugin, { profile, doctorSnapshot: path, workspaceRoot: cwd, maxBytes,
    modelSkillAllowlist: [] })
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
    systemSections,
    async publish(raw) {
      await writeFile(path, typeof raw === 'string' ? raw : JSON.stringify(raw))
      await utimes(path, checkedAt / 1000, checkedAt / 1000)
    },
    age(ms) { now = checkedAt + ms },
    discover(capabilities) { return tool.execute(capabilities ? { capabilities } : {}, { agent, toolSet, signal }) },
    async prepare(text = 'Check available tools') {
      const messages = [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })]
      return ctx.waterfall('agent/pre-step', { ...request, messages }, async () => ({ kind: 'enter', messages }))
    },
    project() {
      const sections = ctx.waterfall('agent/request-projection', { ...request, config: {} }, () => [])
      commitRequestState(session, sections)
      return sections.find(section => section.name === 'gis-state')
    },
  }
}

test('workbench rules fit the UTF-8 context cap and describe the next action in plain language', async t => {
  const f = await doctorFixture(t)
  const rules = f.systemSections.get('gis-workbench-rules')
  const { maxBytes } = bridgePlugin.gisContextBudgetSchema.parse({})
  assert.equal(maxBytes, 4096)
  const bytes = Buffer.byteLength(JSON.stringify(rules), 'utf8')
  t.diagnostic(`gis-workbench-rules: ${bytes} UTF-8 bytes`)
  assert.ok(bytes <= maxBytes)
  for (const wording of [
    /omits filenames or steps, inspect the workspace and data\/ before asking/u,
    /ONE concise merged question.*cutoffs.*requested chart and report/u,
    /unknown.*Never fabricate or publish heuristic cloud-mask rasters/u,
    /BLOCKED_NO_HW_VRAM_ISOLATION.*Never suggest raw GPU passthrough.*approvedTrainer.*--include-dev --authorize-geoai-dev/u,
    /unobserved.*pack_inactive.*policy_denied.*UNAVAILABLE.*Never fake execution.*QGIS Mode B.*hydro\.watershed.*GDAL\/GRASS.*rs-\*.*GeoPackage/u,
    /explain all three modes before or alongside.*首轮前选预设/u,
    /four-state key.*Xpra.*QGIS Mode B.*gis-pack-qgis/u,
    /raster\.quality_mask and raster\.change_detect together.*workbench-all.*qaMask.*runs\/name\.tif.*NDWI/u,
    /GeoJSON\/GPKG plus CSV.*schema-clean directly.*table.*join.*blank-key repair.*csv\.entity.*onInvalid=fail.*map_null.*existing directory/u,
    /vector cartography.*exact layer.*map\.produce_cartography.*primary layout frame.*metric scale bar.*verified layout artifact/u,
    /scope, time range, thresholds or deliverables.*one turn and never re-ask/u,
    /skill-geodata-intake.*dataset\.schema_validate and dataset\.attributes\.clean.*preserve the originals.*Never guess a missing CRS/u,
    /gis_set_active_tools and wait until the next step.*before the first turn.*switch it in Launcher and restart/u,
    /separate GeoAI developer authorization.*single-use approval.*GeoAI or workflow run/u,
    /host, OCI or GPU failure as UNAVAILABLE.*exact capability check returns missing/u,
  ]) assert.match(rules.text, wording)
})

test('a vague request includes direct data files and never enumerates downloads or redirected directories', async t => {
  const listed = []
  const file = name => ({ type: 'file', name })
  const directory = name => ({ type: 'directory', name })
  const f = await doctorFixture(t, 4096, async (_scope, path) => {
    listed.push(path)
    if (path === '.') return { path, entries: [file('area.shp'), directory('downloads'), file('downloads/public/leak.csv'),
      directory('data'), directory('assets'), directory('inputs')] }
    if (path === 'data') return { path, entries: [file('河流.geojson'), file('影像.tif'), file('观测.csv'),
      directory('nested'), file('note.txt'), file('../downloads/leak.csv'), file('bad\\leak.csv')] }
    if (path === 'assets') return { path, entries: [file('grid.tiff')] }
    return { path: 'downloads/public', entries: [file('redirected.csv')] }
  })
  const result = await f.prepare('帮我看看这里有什么数据可以做地图')
  assert.deepEqual(listed, ['.', 'data', 'assets', 'inputs'])
  const message = result.messages.at(-1)
  assert.equal(message.source.kind, 'gis-agent-context')
  const context = JSON.parse(message.content[0].text.split('\n')[1])
  assert.deepEqual(context.files, [
    { path: 'area.shp', kind: 'vector' }, { path: 'data/河流.geojson', kind: 'vector' },
    { path: 'data/影像.tif', kind: 'raster' }, { path: 'data/观测.csv', kind: 'metadata' },
    { path: 'assets/grid.tiff', kind: 'raster' },
  ])
  assert.ok(!f.project().text.includes('河流'))
})

test('workspace context accounts for UTF-8 data paths within the complete message budget', async t => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ type: 'file', name: '测'.repeat(80) + i + '.csv' }))
  const f = await doctorFixture(t, 4096, async (_scope, path) => ({
    path, entries: path === '.' ? [{ type: 'directory', name: 'data' }] : entries,
  }))
  const { content } = (await f.prepare()).messages.at(-1)
  const { files, omitted } = JSON.parse(content[0].text.split('\n')[1])
  assert.ok(files.length > 0 && files.length < 8)
  assert.equal(files.length + omitted, entries.length)
  assert.ok(Buffer.byteLength(JSON.stringify(content)) <= 4096)
  assert.equal(bridgePlugin.gisContextBudgetSchema.safeParse({ maxBytes: 4097 }).success, false)
})

test('Doctor projection retains Broker admission codes for discovery and request context', async t => {
  const f = await doctorFixture(t)
  for (const code of ['BROKER_QUARANTINED', 'BROKER_EXHAUSTED', 'RESOURCE_BUSY']) {
    const snapshot = degradedSnapshot()
    snapshot.capabilities.core_vector_table.status = 'blocked'
    snapshot.capabilities.core_vector_table.reason.code = code
    await f.publish(snapshot)
    const current = await f.discover([coreTool])
    assert.equal(current.runtimeCapabilities.core_vector_table.reasonCode, code)
    assert.equal(current.capabilityGaps[0].runtime.reasonCode, code)
    await f.prepare()
    const state = JSON.parse(f.project().text.split('\n')[1])
    assert.equal(state.capabilities.core_vector_table.reasonCode, code)
  }
})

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
  assert.deepEqual(oci, { capability: 'oci_sandbox', status: 'unknown', reason: 'runtime-tier' })
  assert.deepEqual(current.runtimeCapabilities.oci_sandbox, {
    status: 'not-applicable', reasonCode: 'OCI_NOT_PROBED', affectedPacks: [],
  })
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

const generation = '7be221fc-8e7c-45a7-81b5-272a59ab23c9'
const operation = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const grant = 'a'.repeat(43)

function controlFixture(busy = () => false) {
  const gate = createFreezeControl(grant, generation, busy)
  const client = new FreezeClient(grant)
  const exchange = request => request.readReply(gate.receive(request.line.trimEnd()))
  return { gate, client, exchange, freeze: () => exchange(client.freeze(operation, generation)) }
}

test('idle freeze belongs to one operation until a matching release', async () => {
  const { gate, client, exchange, freeze } = controlFixture()
  assert.equal(freeze(), 'frozen')
  assert.equal(freeze(), 'frozen')
  assert.equal(exchange(client.freeze(other, generation)), 'rejected')
  assert.equal(exchange(client.unfreeze(other, generation)), 'rejected')
  assert.equal(exchange(client.unfreeze(operation, other)), 'rejected')
  assert.throws(() => gate.acquire(), /admission is frozen/u)
  await assert.rejects(gate.run(() => assert.fail('entered while frozen')), /admission is frozen/u)
  assert.equal(exchange(client.unfreeze(operation, generation)), 'released')
  assert.equal(exchange(client.unfreeze(operation, generation)), 'rejected')
  assert.equal(await gate.run(async () => 42), 42)
  assert.equal(exchange(client.freeze(other, generation)), 'frozen')
})

test('busy refusal reopens synchronously and each task releases at most one lease', async () => {
  const { gate, freeze } = controlFixture()
  const pending = Promise.withResolvers()
  const work = gate.run(() => pending.promise)
  assert.equal(freeze(), 'busy')
  const second = gate.acquire()
  second[Symbol.dispose]()
  second[Symbol.dispose]()
  assert.equal(freeze(), 'busy')
  pending.reject(new Error('task failed'))
  await assert.rejects(work, /task failed/u)
  await assert.rejects(gate.run(() => { throw new Error('sync failure') }), /sync failure/u)
  assert.equal(freeze(), 'frozen')
})

test('admission is closed during inspection and a failed inspection cannot leak or strand a hold', () => {
  let inspect = true
  const { gate, freeze } = controlFixture(() => {
    assert.throws(() => gate.acquire(), /admission is frozen/u)
    if (inspect) throw new Error(privateValue + grant)
    return false
  })
  assert.equal(freeze(), 'rejected')
  gate.acquire()[Symbol.dispose]()
  inspect = false
  assert.equal(freeze(), 'frozen')
})

test('control frames authenticate both directions and reject stale launches, tampering and replay', () => {
  const { gate, client, exchange } = controlFixture()
  assert.equal(JSON.stringify(client), '{}')
  assert.throws(() => new FreezeClient(privateValue), { message: 'Invalid Host control credential' })
  assert.equal(exchange(client.freeze(operation, other)), 'rejected')
  const request = client.freeze(operation, generation)
  const line = request.line.trimEnd()
  for (const invalid of [
    '', privateValue, line.replace(operation, ''), line.replace(operation, other),
    line.replace('freeze', 'unfreeze'), line.slice(0, -64), line + ' ' + grant,
    new FreezeClient('b'.repeat(43)).freeze(operation, generation).line.trimEnd(),
  ]) assert.equal(gate.receive(invalid), undefined)
  assert.equal(gate.frozen, false)
  for (const id of [undefined, '', privateValue, grant]) {
    assert.throws(() => client.freeze(id, generation), { message: 'Invalid Host control identity' })
    assert.throws(() => client.unfreeze(operation, id), { message: 'Invalid Host control identity' })
  }
  const reply = gate.receive(line)
  assert.equal(request.readReply(reply), 'frozen')
  assert.equal(request.readReply(reply.replace('frozen', 'busy')), undefined)
  assert.equal(request.readReply(privateValue + grant), undefined)
  const release = client.unfreeze(operation, generation)
  assert.equal(release.readReply(reply), undefined)
  assert.equal(gate.receive(release.line.trimEnd().replace(operation, other)), undefined)
  assert.equal(gate.frozen, true)
  assert.equal(exchange(release), 'released')
  assert.equal(exchange(request), 'rejected')
  assert.equal(gate.frozen, false)
  assert.equal(exchange(client.freeze(other, generation)), 'frozen')
  assert.equal(exchange(release), 'rejected')
  assert.equal(gate.frozen, true)
  for (const frame of [line, reply, release.line, gate.receive(line)]) {
    assert.ok(!frame.includes(grant) && !frame.includes(privateValue))
  }
})

test('Host freeze tracks maintenance through settlement and blocks new compaction while frozen', async t => {
  const { ctx } = await fixture(t)
  const agent = new ReactLoopAgent(ctx, 'maintenance', {}, {
    id: 'maintenance', surface: { nodes: [] }, snapshotEvents: () => [],
  }, {}, 0)
  const detach = ctx.agents.enter(agent)
  t.after(async () => { await agent.scope.dispose(); detach() })
  const initial = Promise.withResolvers()
  const pending = agent.runMaintenance(() => initial.promise)
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new FreezeClient(grant)
  function command(action = 'freeze') {
    const request = client[action](operation, generation)
    input.write(request.line)
    return request.readReply(output.read().toString().trimEnd())
  }
  const binding = ctx.plugin({ inject: ['agents', 'tools'], apply(scope) {
    attachFreezeControl(scope, grant, generation, input, output)
  } })
  await binding
  assert.equal(command(), 'busy')
  initial.resolve()
  await pending
  await agent.whenIdle()
  const done = Promise.withResolvers()
  const compact = agent.runMaintenance(() => done.promise)
  assert.equal(agent.status, 'idle')
  assert.equal(command(), 'busy')
  assert.throws(() => agent.runMaintenance(assert.fail), /already has active work/u)
  done.reject(new Error('compaction failed'))
  await assert.rejects(compact, /compaction failed/u)
  assert.equal(command(), 'frozen')
  assert.throws(() => agent.runMaintenance(assert.fail), /admission is frozen/u)
  assert.equal(command('unfreeze'), 'released')
  assert.equal(await agent.runMaintenance(async () => 'done'), 'done')
  await binding.dispose()
  assert.equal(agent.runMaintenance, ReactLoopAgent.prototype.runMaintenance)
})

test('Host pipe covers running turns, latched wakes, workflow jobs and the native tool pipeline', async t => {
  const entered = Promise.withResolvers()
  const done = Promise.withResolvers()
  const { ctx, agent, step, run, select } = await fixture(t, { async execute() {
    entered.resolve()
    await done.promise
    throw new Error('tool failed')
  } })
  t.after(() => done.resolve())
  const idle = Promise.withResolvers()
  let deliveries = 0
  agent.send = message => {
    if (message.fault) throw new Error('delivery failed')
    deliveries++
  }
  agent.whenIdle = () => idle.promise
  const send = agent.send
  class Workflow extends Service {
    jobs = new Map()
    constructor(scope) { super(scope, 'gisWorkflowDag') }
    queue(id) { this.jobs.set(id, {}) }
    startRun(id) { this.queue(id) }
  }
  const workflow = new Workflow(ctx)
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new FreezeClient(grant)
  const binding = ctx.plugin({ inject: ['agents', 'tools'], apply(scope) {
    attachFreezeControl(scope, grant, generation, input, output)
  } })
  await binding
  input.write(new FreezeClient('b'.repeat(43)).freeze(operation, generation).line)
  assert.equal(output.read(), null)
  function command(action = 'freeze') {
    const request = client[action](operation, generation)
    input.write(request.line.slice(0, 15))
    input.write(request.line.slice(15))
    return request.readReply(output.read().toString().trimEnd())
  }
  agent.status = 'running'
  assert.equal(command(), 'busy')
  agent.status = 'idle'
  assert.throws(() => agent.send({ fault: true }, 'next-turn', true), /delivery failed/u)
  agent.send({}, 'next-turn', true)
  assert.equal(command(), 'busy')
  idle.resolve()
  await idle.promise
  ctx.get('gisWorkflowDag').startRun('queued')
  assert.equal(command(), 'busy')
  workflow.jobs.clear()
  const resolving = Promise.withResolvers()
  const waking = ctx.waterfall('schedule/resolve-agent', agent.id, () => resolving.promise)
  assert.equal(command(), 'busy')
  resolving.resolve(agent)
  await waking
  await select([name], await step())
  const active = await step()
  const running = run(name, active)
  await entered.promise
  assert.equal(command(), 'busy')
  done.resolve()
  assert.equal((await running).isError, true)
  assert.equal(command(), 'frozen')
  const late = { id: 'late', session: { id: 'late' }, send, whenIdle: agent.whenIdle, runMaintenance: assert.fail }
  const scope = createScope(ctx, late)
  late.ctx = scope.ctx
  const detach = ctx.agents.enter(late)
  await ctx.agents.announce(late, 'startup')
  assert.throws(() => late.send({}, 'next-turn', true), /admission is frozen/u)
  assert.throws(() => late.runMaintenance(assert.fail), /admission is frozen/u)
  await scope.dispose()
  detach()
  assert.equal(late.send, send)
  assert.throws(() => agent.send({}, 'next-turn', true), /admission is frozen/u)
  assert.equal(deliveries, 1)
  await assert.rejects(ctx.waterfall('schedule/resolve-agent', agent.id, async () => agent), /admission is frozen/u)
  assert.deepEqual(await ctx.waterfall('agent/pre-step', { agent }, () => assert.fail()), { kind: 'reject' })
  assert.throws(() => ctx.get('gisWorkflowDag').startRun('blocked'), /admission is frozen/u)
  assert.equal(workflow.jobs.size, 0)
  assert.match((await run(name, active)).content[0].text, /admission is frozen/u)
  assert.equal(command('unfreeze'), 'released')
  agent.send({}, 'next-turn', true)
  assert.equal(deliveries, 2)
  await idle.promise
  assert.equal(command(), 'frozen')
  input.end()
  assert.throws(() => agent.send({}, 'next-turn', true), /admission is frozen/u)
  await binding.dispose()
  assert.equal(agent.send, send)
  assert.equal(Object.hasOwn(workflow, 'queue'), false)
  assert.equal(input.listenerCount('data'), 0)
})

for (const pack of ['gis-pack-workbench-all', 'gis-pack-scenario-change-detection']) {
  test(`${pack} stages both registered data QA and change tools for the next step`, async t => {
    const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'registered-rs-'))
    const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
    process.env.GIS_RESOURCE_BROKER_DB = join(workspaceRoot, 'broker.sqlite')
    t.after(() => {
      if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
    })
    t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
    const asset = path => ({ path: 'data/' + path, sha256: 'a'.repeat(64) })
    const before = asset('before.tif')
    const mask = asset('mask.tif')
    const configs = {
      'gis-rs-quality': { workspaceRoot, assets: [{ ...before, source: 'test', license: 'MIT' },
        { ...mask, source: 'test', license: 'MIT', qaSource: 'fixture QA' }] },
      'gis-rs-change': { workspaceRoot, pairs: [{ before, after: asset('after.tif'), mask, declaration: asset('pair.json') }] },
    }
    const selection = compose(compilePacks(profiles.deferredRemote), [pack])
    const patch = launcherPatch(selection, configs).flatMap(row => row.insert ?? [row])
    const bridge = patch.find(row => row.id === 'gis-context-bridge').config
    const names = ['raster.change_detect', 'raster.quality_mask']
    assert.ok(names.every(name => bridge.deferredTools.includes(name)))
    for (const [id, config] of Object.entries(configs)) {
      assert.equal(bridge.thematicActivation.pluginConfigs[id].expression, 'JSON.parse(' + JSON.stringify(JSON.stringify(config)) + ')')
    }
    const { step, select } = await fixture(t, { deployment: { configs,
      load: id => import(`../../../gis/${id.slice(4)}/src/index.ts`) } })
    const initial = await step()
    assert.deepEqual(await select(names, initial), { status: 'STAGED', active: names })
    assert.ok(names.every(name => initial.registration(name) === undefined))
    const active = await step()
    assert.ok(names.every(name => active.exposure(name) === 'activated'))
  })
}
