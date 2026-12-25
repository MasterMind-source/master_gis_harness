import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import { getGisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { createScope } from '@deepseek-ai/dsh-scope'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'
import { installActivation } from '../src/activation.ts'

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
