import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import Tools from '@deepseek-ai/dsh-tools'
import { getGisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import Activation from '../src/index.ts'

const base = 'gis-3d-modeling'
const target = 'gis-3d-analysis'
const viewer = 'gis-3d-web'
const lab = 'gis-geoai-lab'
const terrain = 'gis-terrain-derivatives'
const tabular = 'gis-geoai-tabular-ml'
const developer = 'gis-agent-plugin-creation'
const tool = id => getGisCatalogEntry(id).tools[0]
const resolveStep = (ctx, agent) => ctx.tools.resolve({ agent, signal: new AbortController().signal })

function definition(name, execute = async () => name) {
  return { name, description: name, parameters: { type: 'object' }, output: { schema: {}, render: () => [] }, execute }
}

async function fixture(t, graph = { [base]: [], [target]: [base] }) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('sandboxPolicy', {})
  ctx.provide('sessions', { get: id => sessions.get(id) })
  const sessions = new Map()
  await ctx.plugin(Tools)
  const activation = new Activation(ctx, { schemaVersion: 1, revision: 'test',
    entries: Object.entries(graph).map(([id, requires]) => ({ id, requires, optional: [], binding: null, readiness: 'not-required' })) })
  function createAgent(id) {
    const agent = { id, session: { id } }
    sessions.set(id, agent.session)
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    return { agent, scope }
  }
  const { agent, scope } = createAgent('one')
  const other = createAgent('two').agent
  const events = []
  const policy = {
    deferred: Object.keys(graph).flatMap(id => getGisCatalogEntry(id).tools),
    isRevoked: () => false,
    async load(specifier, entry) {
      events.push(specifier)
      return { plugin: { inject: ['tools'], apply(child) {
        assert.equal(scopeOf(child), agent)
        child.effect(() => () => { events.push('stop ' + entry.id) })
        for (const name of entry.tools) child.effect(() => child.tools.register(definition(name)))
      } } }
    },
  }
  const open = (options = {}, owner = agent) => activation.createAgentMount(owner, { ...policy, ...options })
  return { ctx, agent, other, scope, events, open, policy, activation }
}

test('a child registration is Agent-local, step-pinned and drained before reverse dependency disposal', async t => {
  const { ctx, agent, other, scope, events, open, policy, activation } = await fixture(t)
  const start = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const name = tool(target)
  const owner = open({ async load(specifier, entry) {
    if (entry.id === base) return policy.load(specifier, entry)
    return { plugin: { inject: ['tools'], apply(child) {
      assert.equal(scopeOf(child), agent)
      child.effect(() => child.tools.register(definition(name, async () => {
        start.resolve()
        return finish.promise
      })))
      child.effect(() => async () => {
        events.push('stopping')
        await stopped.promise
        events.push('stopped')
      })
    } } }
  } })
  assert.deepEqual(events, [])
  assert.throws(() => open(), { code: 'PROFILE_BUSY' })
  assert.throws(() => open({}, { ctx }), { code: 'UNSUPPORTED_SCOPE' })
  const before = await resolveStep(ctx, agent)
  assert.deepEqual(await owner.stage([name, name]), [name])
  const mounted = [...getGisCatalogEntry(base).tools, name].sort()
  assert.deepEqual(activation.readAgentActivation(agent, before), {
    requested: [name], mounted, admitted: [], effectTiming: 'next-turn',
  })
  assert.equal(activation.readAgentActivation(other, before), undefined)
  assert.equal(ctx.tools.get(name), undefined)
  assert.equal(ctx.tools.get(name, other), undefined)
  assert.equal(ctx.tools.executable(name, agent), undefined)
  assert.equal(owner.admits(name, before), false)
  const step = await resolveStep(ctx, agent)
  assert.equal(step.exposure(name), 'activated')
  assert.equal(owner.admits(name, step), true)
  assert.equal(owner.admits(tool(base), step), false)
  assert.deepEqual(activation.readAgentActivation(agent).admitted, [])
  assert.deepEqual(owner.snapshot(await resolveStep(ctx, other)).admitted, [])
  const observation = activation.readAgentActivation(agent, step)
  assert.deepEqual(observation, { requested: [name], mounted, admitted: [name], effectTiming: 'next-turn' })
  assert(Object.isFrozen(observation) && Object.isFrozen(observation.requested)
    && Object.isFrozen(observation.mounted) && Object.isFrozen(observation.admitted))
  const body = ctx.tools.executable(name, agent, step)
  await assert.rejects(body.execute({}, { agent: other, toolSet: step }), { code: 'STALE_ADMISSION' })
  const call = body.execute({}, { agent, toolSet: step })
  await start.promise
  const closing = scope.dispose()
  const disposing = owner.dispose()
  assert.equal(owner.dispose(), disposing)
  assert.equal(owner.admits(name, step), false)
  assert.deepEqual(owner.snapshot(step), { requested: [], mounted, admitted: [], effectTiming: 'next-turn' })
  await assert.rejects(body.execute({}, { agent, toolSet: step }), { code: 'STALE_ADMISSION' })
  await assert.rejects(owner.stage([name]), { code: 'CANCELLED' })
  assert.deepEqual(events, [getGisCatalogEntry(base).moduleSpecifier])
  finish.resolve('finished')
  assert.equal(await call, 'finished')
  stopped.resolve()
  await Promise.all([closing, disposing])
  assert.deepEqual(events.slice(1), ['stopping', 'stopped', 'stop ' + base])
  assert.equal(ctx.tools.get(name, agent), undefined)
  assert.equal(ctx.tools.get(tool(base), agent), undefined)
  assert.equal(activation.readAgentActivation(agent, step), undefined)
  assert.deepEqual(observation.admitted, [name])
})

for (const failed of [viewer, target]) {
  test('failed ' + failed + ' rolls back unpublished tools and private services, retaining previous grants', async t => {
    const { ctx, agent, open, policy, events } = await fixture(t, { [base]: [], [viewer]: [], [target]: [viewer] })
    const slots = () => Object.getOwnPropertySymbols(ctx.reflect.store).length
    const owner = open({ async load(specifier, entry) {
      if (entry.id === base) return policy.load(specifier, entry)
      return { plugin: { inject: ['tools'], async apply(child) {
        if (entry.id === viewer) child.provide('gisViewerDelivery', {})
        child.effect(() => () => { events.push(entry.id) })
        child.effect(() => child.tools.register(definition(tool(entry.id))))
        assert.equal(ctx.get('gisViewerDelivery'), undefined)
        assert.equal(ctx.tools.get(tool(viewer), agent), undefined)
        if (entry.id === failed) throw new Error('startup failure')
      } } }
    } })
    await owner.stage([tool(base)])
    const step = await resolveStep(ctx, agent)
    const count = slots()
    await assert.rejects(owner.stage([tool(target)]), /startup failure/)
    assert.deepEqual(events.slice(1), failed === viewer ? [viewer] : [target, viewer])
    assert.equal(slots(), count)
    assert.equal(owner.admits(tool(base), step), true)
    assert.deepEqual(owner.snapshot(step).requested, [tool(base)])
    assert.equal(ctx.tools.get(tool(target), agent), undefined)
    assert.equal(ctx.tools.get(tool(viewer), agent), undefined)
  })
}

test('a separate grant is required throughout the closure and revoked steps never regain admission', async t => {
  const { ctx, agent, open, events, policy } = await fixture(t, { [target]: [developer], [developer]: [], [tabular]: [] })
  const grants = new Set()
  const revoked = new Set()
  const owner = open({
    hasSeparateAuthorization: entry => grants.has(entry.id),
    isRevoked: entry => revoked.has(entry.id),
    async load(specifier, entry) {
      if (entry.id !== tabular) return policy.load(specifier, entry)
      events.push(specifier)
      return { plugin: await import('../../geoai-lab/src/tabular-ml.ts'), config: {} }
    },
  })
  for (const id of [target, tabular]) await assert.rejects(owner.stage([tool(id)]), { code: 'STALE_ADMISSION' })
  assert.deepEqual(events, [])
  grants.add(developer)
  grants.add(tabular)
  const name = tool(target)
  await owner.stage([name, tool(tabular)])
  assert.deepEqual(events, ['@deepseek-ai/dsh-gis-geoai-lab/tabular-ml', '@deepseek-ai/dsh-gis-3d-analysis'])
  const step = await resolveStep(ctx, agent)
  const body = ctx.tools.executable(name, agent, step)
  assert.equal(await body.execute({}, { agent, toolSet: step }), name)
  revoked.add(developer)
  grants.delete(tabular)
  assert.equal(owner.admits(name, step), false)
  assert.equal(await step.recheck(tool(tabular), new AbortController().signal), false)
  await assert.rejects(body.execute({}, { agent, toolSet: step }), { code: 'STALE_ADMISSION' })
  const revoking = owner.revoke()
  assert.equal(ctx.tools.executable(name, agent, step), undefined)
  await revoking
  revoked.clear()
  await owner.stage([name])
  assert.equal(owner.admits(name, step), false)
  assert.equal(owner.admits(name, await resolveStep(ctx, agent)), true)
  await owner.stage([])
  assert.equal(ctx.tools.get(name, agent), undefined)
})

test('revoke during import cancels the transaction before plugin startup', async t => {
  const { ctx, agent, open, events } = await fixture(t)
  const loading = Promise.withResolvers()
  const imported = Promise.withResolvers()
  const owner = open({ load() { loading.resolve(); return imported.promise } })
  const stage = owner.stage([tool(target)])
  await loading.promise
  assert.deepEqual(owner.snapshot(), {
    requested: [tool(target)], mounted: [], admitted: [], effectTiming: 'next-turn',
  })
  await assert.rejects(owner.stage([tool(base)]), { code: 'PROFILE_BUSY' })
  const drain = owner.revoke()
  imported.resolve({ plugin() { events.push('unexpected startup') } })
  await assert.rejects(stage, { code: 'CANCELLED' })
  await drain
  assert.deepEqual(owner.snapshot(), { requested: [], mounted: [], admitted: [], effectTiming: 'next-turn' })
  assert.deepEqual(events, [])
  assert.equal(ctx.tools.get(tool(base), agent), undefined)
})

test('map.produce mounts the cartography QA provider privately and respects a Host override', async t => {
  const map = 'gis-map-production'
  const { ctx, agent, other, open, activation } = await fixture(t, { [map]: [], [target]: [] })
  const name = 'gisMapSemanticQa'
  const providers = () => Object.getOwnPropertySymbols(ctx.reflect.store)
    .map(key => ctx.reflect.store[key]).filter(impl => impl.name === name)
  const owner = open({ async load(specifier, entry) {
    if (entry.id !== map) return { plugin: { apply(child) { child.provide(name, {}) } } }
    return { plugin: await import(specifier), config: {
      cartography: true, python: '/usr/bin/python3', trustedRoots: [process.cwd()], qgisPrefix: '/usr', qgisVersion: '3.44',
      maxFileBytes: 1024, maxZones: 10, maxOutputBytes: 512 * 1024, memoryBytes: 2 ** 30, timeoutMs: 30000,
    } }
  } })
  await assert.rejects(owner.stage([tool(target)]), { code: 'INVALID_MAPPING' })
  await owner.stage(['map.produce'])
  const step = await resolveStep(ctx, agent)
  assert.equal(owner.admits('map.produce', step), true)
  assert.equal(owner.admits('map.produce_cartography', step), false)
  assert.equal(providers().length, 1)
  assert.equal(typeof providers()[0].value.resolve, 'function')
  assert.equal(ctx.get(name), undefined)
  assert.equal(other.ctx.get(name), undefined)
  assert.equal(activation.serviceFor(agent, name), undefined)
  await owner.stage([])
  assert.equal(providers().length, 0)
  const host = { resolve: () => undefined }
  ctx.provide(name, host)
  await owner.stage(['map.produce'])
  assert.equal(owner.admits('map.produce', await resolveStep(ctx, agent)), true)
  assert.equal(providers().length, 1)
  await owner.dispose()
  assert.equal(ctx.get(name), host)
})

test('private viewer, review and terrain recovery bindings survive another Agent unloading', async t => {
  const { ctx, agent, scope, other, open, activation } = await fixture(t, { [viewer]: [], [lab]: [], [terrain]: [] })
  const loads = []
  const recovered = []
  let controllers = 0
  ctx.provide('jobs', {
    attachController() {
      controllers++
      return () => { controllers-- }
    },
    list(id) { recovered.push(id); return [] },
  })
  ctx.provide('jobController', {})
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({ interrupted: [] }) }) })
  const visible = name => Object.getOwnPropertySymbols(ctx.reflect.store)
    .map(key => ctx.reflect.store[key]).filter(impl => impl.name === name)
  const before = Object.getOwnPropertySymbols(ctx.reflect.store).length
  let developerGrant = true
  const options = {
    hasSeparateAuthorization: entry => developerGrant && entry.id === lab,
    async load(specifier, entry) {
      loads.push(specifier)
      if (entry.id === viewer) {
        // The production viewer performs a sandbox worker preflight before these two effects.
        return { plugin: { inject: ['tools', 'sessions', 'sandboxPolicy'], apply(child) {
          child.provide('gisViewerDelivery', { agent: scopeOf(child) })
          child.effect(() => child.tools.register(definition(tool(viewer))))
        } } }
      }
      if (entry.id === lab) return { plugin: await import(specifier), config: {
        workspaceRoot: process.cwd(), inputBytes: 1024, outputBytes: 1024, stdoutBytes: 1024, memoryBytes: 1024, timeoutMs: 1000,
      } }
      return { plugin: await import(specifier), config: {
        python: process.execPath, trustedRoots: [process.cwd()], gdalVersion: '3.9.0', maxFileBytes: 1024,
        maxCells: 100, maxOutputBytes: 1024, memoryBytes: 2 ** 30, timeoutMs: 1000,
      } }
    },
  }
  await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent })
  const first = open(options)
  const second = open(options, other)
  const names = [viewer, lab, terrain].map(tool)
  assert.equal(activation.serviceFor(agent, 'gisGeoaiReview'), undefined)
  await first.stage(names)
  const firstReviewer = activation.serviceFor(agent, 'gisGeoaiReview')
  assert.equal(typeof firstReviewer?.approveOnce, 'function')
  assert.equal(activation.serviceFor(other, 'gisGeoaiReview'), undefined)
  const firstStep = await resolveStep(ctx, agent)
  await first.stage(names)
  assert.equal(loads.length, 3)
  await second.stage(names)
  const secondReviewer = activation.serviceFor(other, 'gisGeoaiReview')
  assert.equal(typeof secondReviewer?.approveOnce, 'function')
  assert.notEqual(firstReviewer, secondReviewer)
  assert.equal(loads.length, 6)
  for (const name of names) {
    assert.equal(ctx.tools.get(name), undefined)
    assert.equal(first.admits(name, firstStep), true)
    assert.notEqual(ctx.tools.get(name, agent), ctx.tools.get(name, other))
  }
  for (const key of ['gisViewerDelivery', 'gisGeoaiReview']) {
    assert.equal(ctx.get(key), undefined)
    const services = visible(key)
    assert.equal(services.length, 2)
    assert.notEqual(services[0].value, services[1].value)
    assert.deepEqual(services.map(service => scopeOf(service.ctx)), [agent, other])
  }
  assert.equal(controllers, 2)
  developerGrant = false
  assert.equal(activation.serviceFor(agent, 'gisGeoaiReview'), undefined)
  assert.equal(activation.serviceFor(other, 'gisGeoaiReview'), undefined)
  assert.equal(activation.serviceFor(agent, 'gisViewerDelivery')?.agent, agent)
  developerGrant = true
  assert.deepEqual(recovered, [agent.id, other.id])
  await ctx.serial(scopeTarget(other, other), 'agent/created', { agent: other })
  assert.deepEqual(recovered, [agent.id, other.id])
  await scope.dispose()
  assert.equal(activation.serviceFor(agent, 'gisGeoaiReview'), undefined)
  assert.equal(activation.serviceFor(other, 'gisGeoaiReview'), secondReviewer)
  assert.equal(controllers, 1)
  assert.deepEqual(recovered, [agent.id, other.id])
  for (const name of names) {
    assert.equal(ctx.tools.get(name, agent), undefined)
    assert.ok(ctx.tools.get(name, other))
  }
  await second.dispose()
  assert.equal(controllers, 0)
  assert.equal(Object.getOwnPropertySymbols(ctx.reflect.store).length, before)
})

for (const id of [viewer, lab, terrain]) {
  test(id + ' rejects duplicate registrations and releases the entire private realm', async t => {
    const { ctx, agent, open } = await fixture(t, { [id]: [] })
    const before = Object.getOwnPropertySymbols(ctx.reflect.store).length
    const owner = open({
      hasSeparateAuthorization: () => true,
      async load() {
        return { plugin: { inject: ['tools'], apply(child) {
          if (id !== terrain) child.provide(id === viewer ? 'gisViewerDelivery' : 'gisGeoaiReview', {})
          for (let i = 0; i < 2; i++) child.effect(() => child.tools.register(definition(tool(id))))
        } } }
      },
    })
    await assert.rejects(owner.stage([tool(id)]), { code: 'INVALID_MAPPING' })
    assert.equal(ctx.tools.get(tool(id), agent), undefined)
    assert.equal(Object.getOwnPropertySymbols(ctx.reflect.store).length, before)
  })
}

test('cycles, unmapped dependencies and cloud entries fail before import', async t => {
  for (const graph of [{ [base]: [target], [target]: [base] }, { [target]: [base] },
    { [target]: ['gis-ext-earth-engine'], 'gis-ext-earth-engine': [] }]) {
    const { events, open } = await fixture(t, graph)
    const owner = open()
    await assert.rejects(owner.stage([tool(target)]), { code: graph['gis-ext-earth-engine'] ? 'UNSUPPORTED_TOOL' : 'INVALID_MAPPING' })
    assert.deepEqual(events, [])
  }
})

test('Agent disposal alone blocks calls immediately and waits for the running body', async t => {
  const { ctx, agent, scope, events, open } = await fixture(t, { [target]: [] })
  const name = tool(target)
  const started = Promise.withResolvers()
  const done = Promise.withResolvers()
  const owner = open({ async load() {
    return { plugin: { inject: ['tools'], apply(child) {
      child.effect(() => () => { events.push('released') })
      child.effect(() => child.tools.register(definition(name, async () => {
        started.resolve()
        await done.promise
        events.push('settled')
      })))
    } } }
  } })
  await owner.stage([name])
  const toolSet = await resolveStep(ctx, agent)
  const body = ctx.tools.executable(name, agent, toolSet)
  const call = body.execute({}, { agent, toolSet })
  await started.promise
  const close = scope.dispose()
  assert.equal(owner.admits(name, toolSet), false)
  await assert.rejects(body.execute({}, { agent, toolSet }), { code: 'STALE_ADMISSION' })
  done.resolve()
  await Promise.all([call, close])
  assert.deepEqual(events, ['settled', 'released'])
  assert.equal(ctx.tools.get(name, agent), undefined)
})

test('a retired handle cannot invalidate a new owner or authorize a replacement registration', async t => {
  const { ctx, agent, open } = await fixture(t)
  const name = tool(target)
  const first = open()
  await first.stage([name])
  const stale = await resolveStep(ctx, agent)
  const oldBody = ctx.tools.executable(name, agent, stale)
  await first.dispose()
  const second = open()
  await second.stage([name])
  const fresh = await resolveStep(ctx, agent)
  await first.revoke()
  assert.equal(second.admits(name, stale), false)
  assert.equal(second.admits(name, fresh), true)
  await assert.rejects(oldBody.execute({}, { agent, toolSet: fresh }), { code: 'STALE_ADMISSION' })
})

test('late registry failure releases already published dependencies and allows retry', async t => {
  const { ctx, agent, open, policy } = await fixture(t)
  let invalid = true
  const owner = open({ async load(specifier, entry) {
    if (!invalid || entry.id === base) return policy.load(specifier, entry)
    return { plugin: { inject: ['tools'], apply(child) {
      child.effect(() => child.tools.register({ ...definition(tool(target)), timeoutMs: -1 }))
    } } }
  } })
  await assert.rejects(owner.stage([tool(target)]), /timeoutMs/)
  for (const id of [base, target]) assert.equal(ctx.tools.get(tool(id), agent), undefined)
  invalid = false
  await owner.stage([tool(target)])
  assert.equal(owner.admits(tool(target), await resolveStep(ctx, agent)), true)
})

test('an ungranted GeoAI entry, missing injection or unapproved service cannot publish', async t => {
  const { ctx, agent, open, events } = await fixture(t, { [target]: [], [lab]: [] })
  let plugin = { inject: ['missingProvider'], apply() {} }
  const owner = open({ async load(_, entry) { events.push(entry.id); return { plugin } } })
  await assert.rejects(owner.stage([tool(lab)]), { code: 'STALE_ADMISSION' })
  assert.deepEqual(events, [])
  await assert.rejects(owner.stage([tool(target)]), { code: 'NOT_READY' })
  plugin = { apply(child) { child.provide('unexpectedService', {}) } }
  await assert.rejects(owner.stage([tool(target)]), { code: 'INVALID_MAPPING' })
  assert.equal(ctx.get('unexpectedService'), undefined)
  assert.equal(ctx.tools.get(tool(target), agent), undefined)
})
