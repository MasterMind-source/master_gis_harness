import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { gisCatalogEntries } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { planCapabilityGap } from '../../agent-planning/src/gap-planning.ts'
import GisAgentToolDiscovery from '../src/index.ts'
import { installDiscoveryTool } from '../src/model.ts'

const libraryPath = new URL('../../../../lib/index.json', import.meta.url)
const library = JSON.parse(await readFile(libraryPath, 'utf8'))
const workflow = gisCatalogEntries.find(row => row.id === 'gis-workflow-dag')
const target = library.domains.find(row => row.id === 'gis-3d-analysis')
const geoai = library.domains.find(row => row.id === 'gis-geoai-vision-guide')
const missing = 'gis-new-capability'
const selector = 'gis_set_active_tools'
const operator = 'gis_extension_run_operator'

async function fixture(t, libraryIndexPath) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const agent = { id: 'agent', session: { id: 'session' } }
  const state = {
    profile: 'gis-core', ready: true, catalog: gisCatalogEntries, inventory: true, mcp: true, extensions: [],
    revoked: new Set(), grantGeoai: false, authoringService: false, denied: new Set(), restricted: new Set(), registered: new Map(), admitted: new Map(),
    deferred: new Set(target.tools), packs: new Set([target.packId]), dependencies: [],
  }
  function register(name, admit = true) {
    const tool = defineTool({ name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      async execute() { assert.fail('discovery dispatched a tool') },
    })
    state.registered.set(name, tool)
    if (admit) state.admitted.set(name, tool)
  }
  const scoped = name => state.restricted.has(name) ? undefined : state.registered.get(name)
  const toolSet = { view: scope => scope === agent ? state.admitted : new Map() }
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined })
  ctx.provide('tools', {
    get: (name, scope) => scope ? scoped(name) : state.registered.get(name),
    executable: (name, scope, step) => step.view(scope).get(name) === scoped(name) ? scoped(name) : undefined,
    definitions: () => [...state.registered.values()].filter(tool => scoped(tool.name)),
  })
  ctx.provide('gisRoutePolicy', { revision: (_session, name) => state.denied.has(name) ? null : undefined })
  ctx.provide('gisPluginActivation', {
    async listApprovedExtensions(_filter, signal) {
      if (state.readExtensions) return state.readExtensions(signal)
      if (state.extensions === null) throw new Error('Extension store unavailable')
      return state.extensions
    },
  })
  ctx.provide('loader', { *entries() {
    yield { options: { id: 'gis-context-bridge' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      profile: state.profile, deferredTools: [...state.deferred], enabledPacks: [...state.packs],
      thematicActivation: {
        isRevoked: (_agent, row) => state.revoked.has(row.id),
        hasSeparateAuthorization: (_agent, row) => state.grantGeoai && row.id.startsWith('gis-geoai-'),
      },
    } } }
    yield { options: { id: 'gis-plugin-activation' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      entries: [target.id, geoai.id, 'gis-geoai-lab', 'gis-geoai-tabular-ml', 'gis-hardware-advisor'].map(id => ({
        id, requires: id === geoai.id ? state.dependencies : [], readiness: 'unknown',
      })),
    } } }
  } })
  const catalog = { async runtimeAggregate() {
    const source = (name, value) => ({ source: name, value, freshness: value === null ? 'unknown' : 'fresh',
      observedAt: null, ttlMs: null })
    return { catalogVersion: 'catalog', sources: {
      catalog: source('catalog', state.catalog), installation: source('loader', state.inventory ? gisCatalogEntries.map(row => ({
        id: row.id, loader: row.id === 'gis-hardware-advisor' || row.id === 'gis-agent-plugin-creation' && state.authoringService ? 'active' : 'unconfigured',
      })) : null), doctor: source('doctor', state.ready === null ? null : { ready: state.ready }),
      mcp: source('mcp', state.mcp ? [] : null), skills: source('skills', []), tools: source('tools', [...state.admitted.keys()]),
    } }
  } }
  const fiber = ctx.plugin(GisAgentToolDiscovery, { labels: [], ...(libraryIndexPath && { libraryIndexPath }) })
  await fiber.ctx.fiber.await()
  const discovery = ctx.get('gisAgentToolDiscovery')
  register(selector)
  return { ctx, state, register, catalog, dispose: () => fiber.ctx.fiber.dispose(),
    discover: (capabilities, cards = {}, signal = new AbortController().signal, runtime = async () => ({})) =>
      discovery.discoverCapabilities(agent, toolSet, { capabilities, ...cards }, catalog, state.profile, runtime, signal) }
}

test('model discovery explains the substring filter and when to call a deferred tool', async t => {
  const f = await fixture(t)
  let definition
  installDiscoveryTool({
    effect(register) { return register() },
    tools: { register(tool) { definition = tool } },
  }, 'gis-core', async () => ({}))
  assert.match(definition.description, /Candidate status describes its catalog design.*capabilities for current availability/u)
  assert.match(definition.description, /gis_set_active_tools and wait for the next step/u)
  assert.match(definition.parameters.properties.text.description, /One case-insensitive substring.*shorter fragment or omit/u)
  const long = await f.discover(undefined, { text: 'map layout legend' })
  const short = await f.discover(undefined, { text: 'MAP' })
  assert.deepEqual(long.candidateCapabilities, [])
  assert.ok(short.candidateCapabilities.some(card => card.tools.includes('map.produce_cartography')))
})

test('exact requests bypass the four-tool card and card-list limits', async t => {
  const f = await fixture(t)
  assert.ok(workflow.tools.length > 4)
  const last = workflow.tools.at(-1)
  f.register(last)
  const result = await f.discover([last, target.tools[0], missing], { text: workflow.id, limit: 1 })
  const [card] = result.candidateCapabilities
  assert.equal(card.id, workflow.id)
  assert.equal(card.tools.length, 4)
  assert.ok(!card.tools.includes(last))
  assert.deepEqual(result.capabilityGaps.map(gap => [gap.capability, gap.status, gap.mode]), [
    [last, 'available', 'active'], [target.tools[0], 'available', 'activation'], [missing, 'missing', undefined],
  ])
  assert.equal(result.capabilityGaps[0].target.source, 'core')
  assert.deepEqual(result.capabilityGaps[1].target, { canonicalId: target.id, source: 'lib', packId: target.packId,
    requiredTools: target.tools, requiredAssets: [], requiresSeparateAuthorization: false })
  const broad = await f.discover([missing], { limit: 1 })
  assert.equal(broad.truncated, true)
  assert.equal(broad.capabilityGaps[0].status, 'missing')
})

test('catalog and physical library lookups never grant execution or development authorization', async t => {
  const f = await fixture(t)
  const asset = library.assets.find(row => row.kind === 'extension')
  const requests = [target.id, geoai.tools[0], geoai.packId, 'agent-plugin-creation', asset.id, asset.files[0].path]
  f.state.deferred.clear()
  const result = await f.discover(requests)
  assert.deepEqual(result.capabilityGaps.map(({ status, reason }) => [status, reason]), [
    ['forbidden', 'policy'], ['forbidden', 'separate-authorization'], ['forbidden', 'separate-authorization'],
    ['forbidden', 'separate-authorization'], ['forbidden', 'policy'], ['forbidden', 'policy'],
  ])
  assert.deepEqual(result.admittedTools, [selector])
  f.state.grantGeoai = true
  f.state.dependencies = ['gis-hardware-advisor']
  f.state.packs.add(geoai.packId)
  for (const name of geoai.tools) f.state.deferred.add(name)
  const granted = await f.discover([geoai.id, 'gis-agent-plugin-creation'])
  assert.equal(granted.capabilityGaps[0].mode, 'activation')
  assert.equal(granted.capabilityGaps[0].target.requiresSeparateAuthorization, true)
  assert.equal(granted.capabilityGaps[1].status, 'forbidden')
  assert.deepEqual(granted.admittedTools, [selector])
  f.state.denied.add(geoai.tools[0])
  assert.equal((await f.discover([geoai.tools[0]])).capabilityGaps[0].reason, 'policy')
  f.state.profile = 'gis-dev-authoring'
  f.state.authoringService = true
  f.ctx.provide('gisAgentPluginCreation', {})
  f.register('gis_author_trial')
  f.state.grantGeoai = false
  const independent = await f.discover(['agent-plugin-creation', geoai.id])
  assert.equal(independent.capabilityGaps[0].mode, 'active')
  assert.equal(independent.capabilityGaps[1].reason, 'separate-authorization')
})

test('the signed launcher overlay discovers an admitted starter trial only with the separate developer pack', async t => {
  const f = await fixture(t)
  f.state.authoringService = true
  f.ctx.provide('gisAgentPluginCreation', {})
  f.register('gis_author_trial')
  const discover = async () => (await f.discover(['gis_author_trial'])).capabilityGaps[0]
  assert.equal((await discover()).reason, 'separate-authorization')
  f.state.packs.add('gis-pack-geoai-dev')
  assert.equal((await discover()).mode, 'active')
  f.state.denied.add('gis_author_trial')
  assert.equal((await discover()).reason, 'separate-authorization')
})

test('incomplete or unavailable discovery does not confirm absence', async t => {
  const f = await fixture(t)
  for (const [key, value] of [['catalog', gisCatalogEntries.slice(0, -1)], ['inventory', false], ['mcp', false],
    ['extensions', null], ['ready', false], ['ready', null]]) {
    const old = f.state[key]
    f.state[key] = value
    assert.equal((await f.discover([missing])).capabilityGaps[0].status, 'unknown', key)
    f.state[key] = old
  }
  f.state.ready = false
  const reply = await f.discover([target.id, geoai.id])
  assert.deepEqual(reply.capabilityGaps.map(({ status }) => status), ['unknown', 'forbidden'])
  f.state.ready = true
  f.state.admitted.clear()
  assert.equal((await f.discover([missing])).capabilityGaps[0].status, 'unknown')
})

test('missing, malformed and truncated library files leave an unmatched capability unknown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gis-capability-gap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const index = join(dir, 'index.json')
  const f = await fixture(t, index)
  assert.equal((await f.discover([missing])).capabilityGaps[0].status, 'unknown')
  for (const content of ['{', JSON.stringify({ ...library, domains: library.domains.slice(0, -1) }),
    JSON.stringify({ ...library, assets: library.assets.slice(0, -1) })]) {
    await writeFile(index, content)
    assert.equal((await f.discover([missing])).capabilityGaps[0].status, 'unknown')
  }
  await writeFile(index, JSON.stringify(library))
  assert.equal((await f.discover([missing])).capabilityGaps[0].status, 'missing')
  const untrusted = { ...target, id: missing, tools: ['library.unapproved'] }
  await writeFile(index, JSON.stringify({ ...library, domains: [...library.domains, untrusted] }))
  const injected = await f.discover([missing, 'library.unapproved', geoai.id])
  assert.deepEqual(injected.capabilityGaps.map(({ status, reason }) => [status, reason]), [
    ['unknown', 'index-incomplete'], ['unknown', 'index-incomplete'], ['forbidden', 'separate-authorization'],
  ])
  assert.deepEqual(injected.admittedTools, [selector])
})

test('approved extension tags resolve across the full signed list with exact snapshot pins', async t => {
  const f = await fixture(t)
  const tag = 'survey-cleanup'
  const pins = { snapshot_id: 'a'.repeat(64), manifest_sha256: 'b'.repeat(64) }
  f.state.extensions = Array.from({ length: 6 }, (_, i) => ({ extension_id: `local-${i}`,
    capability_tags: [i === 5 ? tag : `tag-${i}`], kind: 'operator', contract: {}, ...pins }))
  f.register(operator, false)
  assert.equal((await f.discover([tag])).capabilityGaps[0].status, 'unknown')
  f.register(operator)
  const [found] = (await f.discover([tag], { limit: 1 })).capabilityGaps
  assert.equal(found.status, 'available')
  assert.equal(found.target.canonicalId, 'local-5')
  assert.equal(found.target.source, 'approved-extension')
  assert.deepEqual(found.target.extension, { snapshotId: pins.snapshot_id, manifestSha256: pins.manifest_sha256 })
  f.state.denied.add(operator)
  assert.equal((await f.discover([tag])).capabilityGaps[0].status, 'forbidden')
  f.state.extensions[0].capability_tags.push(tag)
  assert.equal((await f.discover([tag])).capabilityGaps[0].reason, 'ambiguous')
  await assert.rejects(f.discover([tag], {}, AbortSignal.abort()), { name: 'AbortError' })
})

test('disposal cancels both readers and waits for the open index even when the extension read rejects first', async t => {
  const f = await fixture(t)
  const reading = Promise.withResolvers()
  const release = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  const probe = await open(libraryPath)
  const prototype = Object.getPrototypeOf(probe)
  await probe.close()
  const read = prototype.read
  t.mock.method(prototype, 'read', async function (...args) {
    reading.resolve(this)
    await release.promise
    return read.apply(this, args)
  })
  f.state.readExtensions = signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      cancelled.resolve()
      reject(signal.reason)
    }, { once: true })
  })
  const unavailable = { code: 'DISCOVERY_UNAVAILABLE' }
  const request = assert.rejects(f.discover([missing]), unavailable)
  const handle = await reading.promise
  let disposed = false
  const disposal = f.dispose().then(() => { disposed = true })
  try {
    await Promise.race([cancelled.promise, disposal])
    assert.equal(disposed, false)
    await assert.rejects(f.discover([missing]), unavailable)
    assert.notEqual(handle.fd, -1)
  } finally {
    release.resolve()
    await disposal
  }
  assert.equal(handle.fd, -1)
  await request
  await assert.rejects(f.discover([missing]), unavailable)
})

test('same-size substitutions never establish library absence or authorize a creation request', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gis-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const index = join(dir, 'index.json')
  const f = await fixture(t, index)
  const path = library.assets[0].files[0].path
  for (const mutate of [
    ({ assets }) => { assets[0].files[0] = assets[1].files[0] },
    ({ assets }) => { assets[0].files[0].path = 'assets/replacement.qml' },
    ({ assets }) => { assets[0].id = assets[1].id },
    ({ assets }) => { assets[0].files[0].sha256 = '0'.repeat(64) },
    ({ domains }) => { domains[0] = domains[1] },
    ({ domains }) => { domains[0].packId = 'other-pack' },
  ]) {
    const copy = structuredClone(library)
    mutate(copy)
    assert.equal(copy.assets.length, 13)
    assert.equal(copy.assets.flatMap(row => row.files).length, 41)
    await writeFile(index, JSON.stringify(copy))
    for (const gap of (await f.discover([path, missing, target.id])).capabilityGaps) {
      assert.equal(gap.status, 'unknown')
      assert.equal(gap.reason, 'index-incomplete')
      assert.equal(planCapabilityGap(gap).action, 'refuse-creation-mode')
    }
  }
})

test('signed Processing and codec descriptors require live admission of their own execution tool', async t => {
  const f = await fixture(t)
  f.register(operator)
  f.register('gis_io_convert.batch')
  for (const [kind, contract, tool] of [
    ['operator', { kind: 'qgis_script' }, 'gis_ext_qgis_processing.run'],
    ['operator', { kind: 'qgis_model' }, 'gis_ext_qgis_processing.run'],
    ['codec', {}, 'gis_format_decode'],
  ]) {
    const id = 'custom-' + (contract.kind ?? kind)
    f.state.extensions = [{ extension_id: id, kind, contract, capability_tags: [contract.kind ?? 'decode-survey'],
      snapshot_id: 'a'.repeat(64), manifest_sha256: 'b'.repeat(64) }]
    f.state.admitted.delete(tool)
    f.register(tool, false)
    assert.equal((await f.discover([id])).capabilityGaps[0].status, 'unknown')
    f.register(tool)
    assert.deepEqual((await f.discover([id])).capabilityGaps[0].target.requiredTools, [tool])
    f.state.denied.add(tool)
    const [denied] = (await f.discover([id])).capabilityGaps
    assert.deepEqual(denied, { capability: id, canonicalId: id, status: 'forbidden', reason: 'policy' })
    f.state.denied.delete(tool)
    f.state.restricted.add(tool)
    assert.equal((await f.discover([id])).capabilityGaps[0].status, 'forbidden')
    f.state.restricted.delete(tool)
    const owner = gisCatalogEntries.find(entry => entry.tools.includes(tool))
    f.state.revoked.add(owner.id)
    assert.equal((await f.discover([id])).capabilityGaps[0].status, 'forbidden')
    f.state.revoked.delete(owner.id)
  }
})

test('runtime reads finishing during disposal cannot call the catalog', async t => {
  const f = await fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const aggregate = t.mock.method(f.catalog, 'runtimeAggregate')
  const request = assert.rejects(f.discover([missing], {}, undefined, (_agent, signal) => {
    started.resolve(signal)
    return release.promise
  }), { code: 'DISCOVERY_UNAVAILABLE' })
  const signal = await started.promise
  const disposal = f.dispose()
  signal.addEventListener('abort', () => release.resolve({}), { once: true })
  if (signal.aborted) release.resolve({})
  await Promise.all([disposal, request])
  assert.equal(aggregate.mock.callCount(), 0)
})
