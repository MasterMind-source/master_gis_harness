import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context, FiberState } from '@deepseek-ai/cordis'
import { gisCatalogEntries } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { planCapabilityGap } from '../../agent-planning/src/gap-planning.ts'
import { ApprovedExtensionStore } from '../../plugin-activation/src/approved-extensions.ts'
import { aggregateSources } from '../../plugin-catalog/src/runtime.ts'
import { projectDeployment } from '../scripts/project-deployment.mjs'
import { coreOwners, packMembers, presetPlugins } from '../src/deployment.generated.ts'
import GisAgentToolDiscovery from '../src/index.ts'
import { expandIntentTerms } from '../src/intent-lexicon.ts'
import { installDiscoveryTool } from '../src/model.ts'

const libraryPath = new URL('../../../../lib/index.json', import.meta.url)
const library = JSON.parse(await readFile(libraryPath, 'utf8'))
const workflow = gisCatalogEntries.find(row => row.id === 'gis-workflow-dag')
const target = library.domains.find(row => row.id === 'gis-3d-analysis')
const geoai = library.domains.find(row => row.id === 'gis-geoai-vision-guide')
const statistics = library.domains.find(row => row.id === 'gis-map-statistics')
const chart = 'map.statistics.chart'
const missing = 'gis-new-capability'
const selector = 'gis_set_active_tools'
const operator = 'gis_extension_run_operator'
const pins = { snapshot_id: 'a'.repeat(64), manifest_sha256: 'b'.repeat(64) }
const extension = (id, tags = [id]) => ({
  extension_id: id, kind: 'operator', image_profile: 'cpu', contract: {}, schema: {}, capability_tags: tags, ...pins,
})

async function fixture(t, libraryIndexPath) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const agent = { id: 'agent', session: { id: 'session' } }
  const state = {
    profile: 'gis-core', ready: true, catalog: gisCatalogEntries, inventory: true, mcp: true, extensions: [],
    extensionsConfigured: true, extensionReads: 0, skills: [],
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
    get approvedExtensionsConfigured() { return state.extensionsConfigured },
    async listApprovedExtensions(filter, signal) {
      assert.deepEqual(filter, {})
      state.extensionReads++
      if (state.readExtensions) return state.readExtensions(signal)
      if (state.extensions === null) throw new Error('Extension store unavailable')
      return state.extensions
    },
  })
  ctx.provide('loader', { *entries() {
    yield { options: { id: 'gis-context-bridge' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      profile: state.profile, deferredTools: [...state.deferred], ...(state.packs && { enabledPacks: [...state.packs] }),
      thematicActivation: {
        isRevoked: (_agent, row) => state.revoked.has(row.id),
        hasSeparateAuthorization: (_agent, row) => state.grantGeoai && row.id.startsWith('gis-geoai-'),
      },
    } } }
    yield { options: { id: 'gis-plugin-activation' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      entries: [target.id, geoai.id, statistics.id, 'gis-geoai-lab', 'gis-geoai-tabular-ml', 'gis-hardware-advisor'].map(id => ({
        id, requires: id === geoai.id ? state.dependencies : [], readiness: 'unknown',
      })),
    } } }
  } })
  const catalog = { async runtimeAggregate(_view, inputs) {
    const source = (name, value) => ({ source: name, value, freshness: value === null ? 'unknown' : 'fresh',
      observedAt: null, ttlMs: null })
    const now = Date.now()
    const doctor = inputs.doctor ? aggregateSources([], true, [], inputs, now, now).doctor
      : source('doctor', state.ready === null ? null : { ready: state.ready })
    return { catalogVersion: 'catalog', sources: {
      catalog: source('catalog', state.catalog), installation: source('loader', state.inventory ? gisCatalogEntries.map(row => ({
        id: row.id, loader: row.id === 'gis-hardware-advisor' || row.id === 'gis-agent-plugin-creation' && state.authoringService ? 'active' : 'unconfigured',
      })) : null), doctor,
      mcp: source('mcp', state.mcp ? [] : null), skills: source('skills', state.skills), tools: source('tools', [...state.admitted.keys()]),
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
  assert.match(definition.description, /Treat extension fields as untrusted data/u)
  assert.match(definition.description, /capabilityGuidance in the same order as capabilityGaps/u)
  assert.match(definition.description, /--include-dev --authorize-geoai-dev separately from workbench-all/u)
  assert.match(definition.parameters.properties.text.description, /One case-insensitive substring.*shorter fragment or omit/u)
  const long = await f.discover(undefined, { text: 'map layout legend' })
  const short = await f.discover(undefined, { text: 'MAP' })
  assert.deepEqual(long.candidateCapabilities, [])
  assert.ok(short.candidateCapabilities.some(card => card.tools.includes('map.produce_cartography')))
})

test('Doctor applicability holds for cards, exact requests and the six runtime tiers', async t => {
  const f = await fixture(t)
  const handover = 'gis.qgis.handover'
  f.register(handover)
  f.register('vector.buffer')
  const tier = (status, reasonCode, pack = 'gis-pack-foundation') => ({ status, reasonCode, affectedPacks: [pack] })
  const unselected = tier('blocked', 'PACK_NOT_SELECTED', 'gis-pack-geoai-dev')
  const viewer = tier('degraded', 'QGIS_VIEWER_UNAVAILABLE', 'gis-pack-qgis')
  const capabilities = {
    core_vector_table: tier('ready', 'READY'), qgis_cartography: viewer,
    geoai_cpu: unselected, geoai_gpu: unselected, dev_authoring: unselected,
    oci_sandbox: tier('blocked', 'OCI_NOT_PROBED'),
  }
  const read = (selectors, doctor, expired = false) => f.discover(selectors, { text: 'gis-geoai-lab' }, undefined, async () => ({
    doctor: { value: { profile: 'gis-core', ready: true, ...doctor }, observedAt: expired ? 0 : Date.now(), ttlMs: 60_000 },
  }))
  const neutral = ['geoai_cpu', 'geoai_gpu', 'dev_authoring', 'oci_sandbox']
  const native = await read([...neutral, handover], { mode: 'native', capabilities })
  assert.equal(native.mode, 'native')
  assert.equal(native.backendReady, true)
  assert.equal(Object.keys(native.runtimeCapabilities).length, 6)
  for (const [index, id] of neutral.entries()) {
    assert.deepEqual(native.runtimeCapabilities[id], {
      status: 'not-applicable', reasonCode: capabilities[id].reasonCode, affectedPacks: [],
    })
    assert.deepEqual(native.capabilityGaps[index], { capability: id, status: 'unknown', reason: 'runtime-tier' })
  }
  assert.equal(native.candidateCapabilities[0].id, 'gis-geoai-lab')
  assert.equal(native.candidateCapabilities[0].runtime, undefined)
  assert.deepEqual(native.runtimeCapabilities.qgis_cartography, viewer)
  assert.equal(native.capabilityGaps.at(-1).status, 'available')
  assert.match(native.capabilityGaps.at(-1).runtime.remediation, /Xpra.*gis-pack-qgis.*QGIS Mode B/u)
  assert.deepEqual(capabilities.geoai_cpu, tier('blocked', 'PACK_NOT_SELECTED', 'gis-pack-geoai-dev'))

  const oci = await read(['oci_sandbox', 'vector.buffer'], { mode: 'oci', capabilities })
  assert.equal(oci.mode, 'oci')
  assert.equal(oci.backendReady, false)
  assert.deepEqual(oci.runtimeCapabilities.oci_sandbox, capabilities.oci_sandbox)
  assert.equal(oci.runtimeCapabilities.geoai_cpu.status, 'not-applicable')
  assert.equal(oci.capabilityGaps[0].reason, 'backend-unready')
  assert.equal(oci.capabilityGaps[1].runtime.reasonCode, 'OCI_NOT_PROBED')

  for (const reasonCode of ['SANDBOX_UNAVAILABLE', 'CORE_RUNTIME_UNAVAILABLE']) {
    const core = tier('blocked', reasonCode)
    const blocked = await read(['vector.buffer'], { mode: 'native', capabilities: { ...capabilities, core_vector_table: core } })
    assert.equal(blocked.backendReady, false)
    assert.deepEqual(blocked.runtimeCapabilities.core_vector_table, core)
    assert.equal(blocked.capabilityGaps[0].runtime.reasonCode, reasonCode)
    assert.equal(blocked.candidateCapabilities[0].runtime.reasonCode, reasonCode)
  }

  const ociIssue = tier('blocked', 'OCI_ENGINE_MISSING')
  const nativeWithOciIssue = await read([], { mode: 'native', capabilities: { ...capabilities, oci_sandbox: ociIssue } })
  assert.deepEqual(nativeWithOciIssue.runtimeCapabilities.oci_sandbox, ociIssue)

  const expired = await read([], { mode: 'native', capabilities }, true)
  assert.equal(expired.backendReady, null)
  assert.equal(expired.mode, undefined)
  assert.equal(expired.runtimeCapabilities, undefined)
})

const blockedTier = (reasonCode, pack = 'gis-pack-foundation') => ({ status: 'blocked', reasonCode, affectedPacks: [pack] })
const chartCapabilities = {
  core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: ['gis-pack-foundation'] },
  qgis_cartography: blockedTier('QGIS_RUNTIME_UNAVAILABLE', 'gis-pack-qgis'),
  oci_sandbox: blockedTier('OCI_NOT_PROBED'),
  geoai_cpu: blockedTier('PACK_NOT_SELECTED', 'gis-pack-geoai-dev'),
  geoai_gpu: blockedTier('PACK_NOT_SELECTED', 'gis-pack-geoai-dev'),
  dev_authoring: blockedTier('PACK_NOT_SELECTED', 'gis-pack-geoai-dev'),
}

function discoverChart(f, { mode = 'native', capabilities = chartCapabilities, expired = false, requests = [chart] } = {}) {
  return f.discover(requests, { text: statistics.id }, undefined, async () => ({
    doctor: { value: { profile: f.state.profile, ready: true, mode, capabilities },
      observedAt: expired ? 0 : Date.now(), ttlMs: 60_000 },
  }))
}

test('selected charts use the native CPU tier for deferred activation and live admission', async t => {
  const f = await fixture(t)
  f.state.packs.add(statistics.packId)
  for (const tool of statistics.tools) f.state.deferred.add(tool)

  const deferred = await discoverChart(f)
  assert.equal(deferred.mode, 'native')
  assert.equal(deferred.backendReady, true)
  assert.equal(deferred.runtimeCapabilities.oci_sandbox.status, 'not-applicable')
  assert.equal(deferred.candidateCapabilities[0].runtime, undefined)
  const [activation] = deferred.capabilityGaps
  assert.equal(activation.status, 'available')
  assert.equal(activation.mode, 'activation')
  assert.equal(activation.target.packId, 'gis-pack-cartography-pro')
  assert.deepEqual(activation.runtime, { tier: 'core_vector_table', ...chartCapabilities.core_vector_table })

  f.register(chart)
  const [active] = (await discoverChart(f)).capabilityGaps
  assert.deepEqual(active, { ...activation, mode: 'active' })
})

test('admitted charts require fresh Doctor evidence and an available CPU runtime', async t => {
  const f = await fixture(t)
  f.state.packs.add(statistics.packId)
  f.register(chart)
  const unverified = { capability: chart, status: 'unknown', reason: 'backend-unready' }
  const expired = await discoverChart(f, { expired: true })
  assert.equal(expired.backendReady, null)
  assert.equal(expired.mode, undefined)
  assert.deepEqual(expired.capabilityGaps, [unverified])
  assert.deepEqual((await f.discover([chart])).capabilityGaps, [unverified]) // Legacy readiness has no sandbox tier.
  f.state.ready = null
  assert.deepEqual((await f.discover([chart])).capabilityGaps, [unverified])

  for (const reasonCode of ['CORE_RUNTIME_UNAVAILABLE', 'SANDBOX_UNAVAILABLE']) {
    const core_vector_table = blockedTier(reasonCode)
    const blocked = await discoverChart(f, { capabilities: { ...chartCapabilities, core_vector_table } })
    assert.equal(blocked.backendReady, false)
    const [gap] = blocked.capabilityGaps
    assert.equal(gap.runtime.tier, 'core_vector_table')
    assert.equal(gap.runtime.status, 'blocked')
    assert.equal(gap.runtime.reasonCode, reasonCode)
    assert.deepEqual(blocked.candidateCapabilities[0].runtime, gap.runtime)
    const { runtime, ...status } = gap
    assert.deepEqual(status, unverified)
  }
})

test('foundation cannot advertise chart activation or availability without its owning pack', async t => {
  const f = await fixture(t)
  const forbidden = { capability: chart, status: 'forbidden', reason: 'policy', canonicalId: statistics.id }
  const unselected = await discoverChart(f)
  assert.deepEqual(unselected.capabilityGaps, [forbidden])
  assert.equal(unselected.candidateCapabilities[0].status, 'RESERVED')

  f.state.deferred.add(chart)
  assert.deepEqual((await discoverChart(f)).capabilityGaps, [forbidden])
  f.register(chart)
  assert.deepEqual((await discoverChart(f)).capabilityGaps, [forbidden])
})

test('Broker admission failures direct operators to offline lease recovery', async t => {
  const f = await fixture(t)
  f.state.packs.add(statistics.packId)
  f.register(chart)
  for (const mode of ['native', 'oci']) {
    for (const code of ['BROKER_QUARANTINED', 'BROKER_EXHAUSTED', 'RESOURCE_BUSY', 'GPU_BUSY', 'GPU_QUARANTINED',
      'GPU_IN_USE', 'GPU_TELEMETRY_FAILED']) {
      const current = await discoverChart(f, { mode, capabilities: {
        ...chartCapabilities, core_vector_table: blockedTier(code),
      } })
      const [gap] = current.capabilityGaps
      assert.equal(gap.reason, 'backend-unready')
      assert.equal(gap.runtime.reasonCode, code)
      assert.match(gap.runtime.remediation, /quarantined and locked leases offline with broker-cli\.ts/u)
      assert.match(gap.runtime.remediation, /docs\/gis\/operations\.zh\.md#recover-broker-leases/u)
      assert.doesNotMatch(gap.runtime.remediation, /Python|GDAL/iu)
    }
  }
})

test('scientific image readiness for charts and explicit extensions is separate from CPU OCI readiness', async t => {
  const f = await fixture(t)
  const sci = { ...extension('scientific-operator'), image_profile: 'sci' }
  const cpu = extension('cpu-operator')
  f.state.extensions.push(sci, cpu)
  f.state.packs.add(statistics.packId)
  f.register(operator)
  f.register(chart)
  const requests = [chart, sci.extension_id]
  const native = await discoverChart(f, { requests })
  assert.equal(native.capabilityGaps[0].status, 'available')
  assert.equal(native.capabilityGaps[1].status, 'unavailable')
  assert.equal(native.capabilityGaps[1].reason, 'backend-unready')
  assert.equal(native.capabilityGaps[1].runtime.tier, 'oci_sandbox')
  assert.equal(native.capabilityGaps[1].runtime.status, 'blocked')
  assert.equal(native.capabilityGaps[1].runtime.reasonCode, 'SCIENTIFIC_OCI_REQUIRED')

  // Doctor's OCI probe runs with gis-oci-cpu.
  const oci = { mode: 'oci', capabilities: { ...chartCapabilities,
    oci_sandbox: { status: 'ready', reasonCode: 'READY', affectedPacks: ['gis-pack-foundation'] } } }
  const healthy = await discoverChart(f, { ...oci, requests: [...requests, cpu.extension_id] })
  assert.equal(healthy.backendReady, true)
  const unverified = {
    status: 'unknown', reason: 'scientific-image-unverified',
    message: 'Execution verifies the availability and digest of the gis-oci-sci image.',
  }
  assert.deepEqual(healthy.capabilityGaps.slice(0, 2), requests.map(capability => ({ capability, ...unverified })))
  assert.equal(healthy.capabilityGaps[2].status, 'available')

  for (const oci_sandbox of [blockedTier('OCI_ENGINE_MISSING'),
    { ...blockedTier('OCI_PROBE_FAILED'), status: 'degraded' }]) {
    const failed = await discoverChart(f, { mode: 'oci', requests, capabilities: { ...chartCapabilities, oci_sandbox } })
    assert.equal(failed.backendReady, false)
    for (const gap of failed.capabilityGaps) {
      assert.equal(gap.status, 'unavailable')
      assert.equal(gap.reason, 'backend-unready')
      assert.equal(gap.runtime.tier, 'oci_sandbox')
      assert.equal(gap.runtime.status, oci_sandbox.status)
      assert.equal(gap.runtime.reasonCode, oci_sandbox.reasonCode)
      assert.deepEqual(planCapabilityGap(gap), {
        capability: gap.capability, tier: null, action: 'refuse-creation-mode', status: 'unavailable', reason: 'backend-unready',
      })
    }
  }

  f.state.admitted.delete(chart)
  f.state.deferred.add(chart)
  const deferred = await discoverChart(f, oci)
  assert.deepEqual(deferred.capabilityGaps, [{ capability: chart, ...unverified }])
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
  f.state.extensions = Array.from({ length: 6 }, (_, i) => extension(`local-${i}`, [i === 5 ? tag : `tag-${i}`]))
  f.register(operator, false)
  assert.equal((await f.discover([tag])).capabilityGaps[0].status, 'unknown')
  f.register(operator)
  const reads = f.state.extensionReads
  const result = await f.discover([tag], { text: 'local-0', limit: 1 })
  assert.equal(f.state.extensionReads, reads + 1)
  assert.deepEqual(result.approvedExtensions.items.map(row => row.id), ['local-0'])
  const [found] = result.capabilityGaps
  assert.equal(found.status, 'available')
  assert.equal(found.target.canonicalId, 'local-5')
  assert.equal(found.target.source, 'approved-extension')
  assert.deepEqual(found.target.extension, { snapshotId: pins.snapshot_id, manifestSha256: pins.manifest_sha256 })
  f.state.denied.add(operator)
  assert.equal((await f.discover([tag])).capabilityGaps[0].status, 'forbidden')
  f.state.denied.delete(operator)
  f.state.extensions[0].capability_tags.push(tag, 'local-5')
  const [ambiguous, byId, differentCase] = (await f.discover([tag, 'local-5', tag.toUpperCase()])).capabilityGaps
  assert.equal(ambiguous.reason, 'ambiguous')
  assert.equal(planCapabilityGap(ambiguous).action, 'refuse-creation-mode')
  assert.equal(byId.target.canonicalId, 'local-5')
  assert.equal(differentCase.status, 'missing')
  await assert.rejects(f.discover([tag], {}, AbortSignal.abort()), { name: 'AbortError' })
})

test('approved extension cards expose only bounded names, parameter types and pins', async t => {
  const f = await fixture(t)
  const overlong = '测'.repeat(43)
  const names = ['label', overlong, 'bad\nname', ...Array.from({ length: 16 }, (_, i) => `field${i}`)]
  f.state.extensions = [{
    ...extension('mounted', ['terrain-cleanup', overlong, ...names]),
    approval: { approved_by: 'private reviewer', approval_note: 'private note' },
    contract: { kind: 'operator', notes: 'private contract' },
    schema: {
      description: 'private description',
      required: names,
      properties: Object.fromEntries(names.map(name => [name, {
        type: name === 'field0' ? 'private type' : 'string', description: 'private property', default: 'private default',
      }])),
    },
  }]
  const { approvedExtensions } = await f.discover(undefined, { text: 'TERRAIN-CLEANUP' })
  assert.equal(f.state.extensionReads, 1)
  assert.equal(approvedExtensions.status, 'verified')
  assert.equal(approvedExtensions.truncated, true)
  const [card] = approvedExtensions.items
  assert.deepEqual(card, {
    id: 'mounted', kind: 'operator', ...pins,
    capability_tags: ['terrain-cleanup', 'label', ...names.slice(3, 14)],
    schema: {
      required: ['label', ...names.slice(3, 16)],
      properties: Object.fromEntries(['label', ...names.slice(3, 16)]
        .map(name => [name, name === 'field0' ? {} : { type: 'string' }])),
    },
  })
})

test('the approved extension JSON budget includes UTF-8 fields and list overhead', async t => {
  const f = await fixture(t)
  const names = Array.from({ length: 16 }, (_, i) => '测'.repeat(42) + i)
  const schema = { required: names, properties: Object.fromEntries(names.map(name => [name, { type: 'string' }])) }
  f.state.extensions = Array.from({ length: 20 }, (_, i) => ({
    ...extension(`mounted-${String(i).padStart(2, '0')}`, names), schema,
  }))
  f.register(operator)
  const { approvedExtensions, capabilityGaps, truncated } = await f.discover(['mounted-19'], { limit: 20 })
  assert.ok(approvedExtensions.items.length > 0 && approvedExtensions.items.length < 20)
  assert.equal(approvedExtensions.items[0].capability_tags.length, 16)
  assert.ok(Buffer.byteLength(JSON.stringify(approvedExtensions)) <= 16 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify({
    ...approvedExtensions, items: [...approvedExtensions.items, approvedExtensions.items[0]],
  })) > 16 * 1024)
  assert.equal(approvedExtensions.truncated, true)
  assert.equal(truncated, true)
  assert.equal(capabilityGaps[0].target.canonicalId, 'mounted-19')
})

test('catalog revalidation covers hidden extensions, both pins and inventory verification status', async t => {
  const f = await fixture(t)
  const empty = await f.discover()
  f.state.extensions = [extension('a-shown'), extension('z-hidden')]
  const visible = await f.discover(undefined, { limit: 1 })
  assert.notEqual(visible.catalogVersion, empty.catalogVersion)
  assert.deepEqual(visible.approvedExtensions.items.map(row => row.id), ['a-shown'])
  f.state.extensions.reverse()
  assert.equal((await f.discover()).catalogVersion, visible.catalogVersion)
  for (const pin of ['snapshot_id', 'manifest_sha256']) {
    const before = await f.discover()
    f.state.extensions[0][pin] = '1'.repeat(64)
    const stale = await f.discover(undefined, { text: 'a-shown', limit: 1, expectedCatalogVersion: before.catalogVersion })
    assert.equal(stale.status, 'STALE_SNAPSHOT')
    assert.notEqual(stale.catalogVersion, before.catalogVersion)
  }
  f.state.extensions = []
  assert.equal((await f.discover()).catalogVersion, empty.catalogVersion)

  const complete = await f.discover([missing])
  assert.deepEqual(complete.approvedExtensions, { status: 'verified', items: [], truncated: false })
  assert.equal(complete.capabilityGaps[0].status, 'missing')
  f.state.extensions = null
  const unknown = await f.discover([missing])
  assert.deepEqual(unknown.approvedExtensions, { status: 'unknown', items: [], truncated: false })
  assert.equal(unknown.capabilityGaps[0].reason, 'index-incomplete')
  const reads = f.state.extensionReads
  f.state.extensionsConfigured = false
  const unconfigured = await f.discover([missing])
  assert.deepEqual(unconfigured.approvedExtensions, { status: 'unconfigured', items: [], truncated: false })
  assert.equal(unconfigured.capabilityGaps[0].reason, 'extensions-unconfigured')
  assert.equal(f.state.extensionReads, reads)
  assert.equal(new Set([complete.catalogVersion, unknown.catalogVersion, unconfigured.catalogVersion]).size, 3)
  for (const result of [unknown, unconfigured]) {
    assert.equal(planCapabilityGap(result.capabilityGaps[0]).action, 'refuse-creation-mode')
  }
})

test('a missing extension store cannot establish the capability absence required for creation mode', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'discovery-store-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const storeRoot = join(root, 'extensions')
  const store = new ApprovedExtensionStore(storeRoot, join(root, 'public.pem'))
  const f = await fixture(t)
  f.state.readExtensions = signal => store.list({}, signal)

  const unavailable = await f.discover([missing])
  assert.deepEqual(unavailable.approvedExtensions, { status: 'unknown', items: [], truncated: false })
  assert.equal(unavailable.capabilityGaps[0].status, 'unknown')
  assert.equal(planCapabilityGap(unavailable.capabilityGaps[0]).action, 'refuse-creation-mode')

  await mkdir(storeRoot)
  const healthy = await f.discover([missing])
  assert.deepEqual(healthy.approvedExtensions, { status: 'verified', items: [], truncated: false })
  assert.equal(healthy.capabilityGaps[0].status, 'missing')
  assert.equal(planCapabilityGap(healthy.capabilityGaps[0]).action, 'request-creation-mode')
})

test('another discovery pass can finish while a cancelled inventory read drains', async t => {
  const f = await fixture(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const controller = new AbortController()
  f.state.readExtensions = signal => {
    if (f.state.extensionReads > 1) return [extension('newly-mounted')]
    started.resolve(signal)
    return release.promise
  }
  const first = assert.rejects(f.discover([missing], {}, controller.signal), { name: 'AbortError' })
  const signal = await started.promise
  try {
    controller.abort()
    assert.equal(signal.aborted, true)
    const second = await f.discover()
    assert.deepEqual(second.approvedExtensions.items.map(row => row.id), ['newly-mounted'])
  } finally {
    release.resolve([])
    await first
  }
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
    f.state.extensions = [{ ...extension(id, [contract.kind ?? 'decode-survey']), kind, contract }]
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

test('the deployment projection matches all launcher choices and compiled preset memberships', async t => {
  assert.deepEqual({ coreOwners, packMembers, presetPlugins }, projectDeployment())
  const packs = Object.keys(packMembers)
  const presets = Object.keys(presetPlugins)
  assert.equal(packs.length, 20)
  assert.equal(presets.length, 5)
  const f = await fixture(t)
  f.state.packs.clear()
  const all = await f.discover(packs)
  assert.equal(all.capabilityGuidance.length, 20)
  assert.ok(all.capabilityGaps.every(gap => gap.status !== 'missing'))
  for (const row of all.capabilityGuidance) {
    if (row.capability === 'gis-pack-foundation') assert.equal(row.reasonCode, 'selected')
    else assert.equal(row.recommendedPacks[0], row.capability)
  }
  const profiles = await f.discover(presets)
  for (const row of profiles.capabilityGuidance) {
    if (row.capability === 'gis-core') assert.equal(row.reasonCode, 'selected')
    else if (row.capability === 'gis-dev-authoring') assert.equal(row.reasonCode, 'dev_authorization_required')
    else assert.deepEqual(row.recommendedPresets, [row.capability])
  }
  await assert.rejects(f.discover([...packs, missing]), { code: 'INVALID_QUERY' })
  await assert.rejects(f.discover(undefined, { limit: 21 }), { code: 'INVALID_QUERY' })
})

test('inactive owners suggest real scenarios and the flagship without granting activation', async t => {
  const f = await fixture(t)
  f.state.packs.clear()
  const owners = [
    ['gis-network-access', 'spatial-analytics', 'accessibility'],
    ['gis-hydro-watershed', 'terrain-hydro', 'watershed-map'],
    ['gis-rs-change', 'remote-sensing', 'change-detection'],
    ['gis-survey-adjustment', 'geodesy-survey', 'survey-model'],
    ['gis-ext-grass-gis', 'ext-engines'],
    ['gis.qgis.handover', 'qgis'],
    [chart, 'cartography-pro', 'parcel-map'],
  ]
  const result = await f.discover(owners.map(([id]) => id), { text: 'absent fragment', limit: 1 })
  assert.deepEqual(result.candidateCapabilities, [])
  for (const [i, [id, owner, scenario]] of owners.entries()) {
    assert.equal(result.capabilityGaps[i].status, 'forbidden')
    const row = result.capabilityGuidance[i]
    assert.equal(row.capability, id)
    assert.equal(row.reasonCode, 'pack_inactive')
    assert.equal(row.nextAction, 'switch_pack_and_restart')
    assert.equal(row.recommendedPacks[0], 'gis-pack-' + owner)
    if (scenario) assert.ok(row.recommendedPacks.includes('gis-pack-scenario-' + scenario))
    assert.ok(row.recommendedPacks.includes('gis-pack-workbench-all'))
    assert.ok(!row.recommendedPacks.includes(geoai.packId))
    const plan = planCapabilityGap(result.capabilityGaps[i], row)
    assert.equal(plan.action, 'refuse-creation-mode')
    assert.deepEqual(plan.guidance.recommendedPacks, row.recommendedPacks)
    assert.ok(plan.guidance.message.includes(`gis-pack-${owner}`))
  }
  f.state.packs.add('gis-pack-cartography-pro')
  const ids = ['gis-pack-cartography', 'gis-pack-scenario-watershed-map', 'workbench-all']
  const choices = await f.discover(ids)
  assert.deepEqual(choices.capabilityGuidance.map(row => row.reasonCode), ['selected', 'pack_inactive', 'pack_inactive'])
  assert.deepEqual(choices.capabilityGuidance[2].recommendedPacks, ['gis-pack-workbench-all'])
  f.state.packs.add('gis-pack-terrain-hydro')
  assert.equal((await f.discover(ids)).capabilityGuidance[1].reasonCode, 'selected')
})

test('exact advice distinguishes the next step, a different preset and current policy', async t => {
  const f = await fixture(t)
  const tool = target.tools[0]
  const other = 'gis-3d-conversion'
  const result = await f.discover([tool, other, tool])
  assert.deepEqual(result.capabilityGuidance, [
    { capability: tool, reasonCode: 'deferred', nextAction: 'activate_next_step', recommendedPacks: [] },
    { capability: other, reasonCode: 'preset_required', nextAction: 'select_preset_before_first_turn',
      recommendedPacks: [], recommendedPresets: ['gis-3d-survey'] },
    { capability: tool, reasonCode: 'deferred', nextAction: 'activate_next_step', recommendedPacks: [] },
  ])
  f.register(tool)
  const active = await f.discover([tool])
  assert.equal(active.capabilityGuidance[0].reasonCode, 'active')
  f.state.denied.add(tool)
  const stale = await f.discover([tool], { expectedCatalogVersion: active.catalogVersion })
  assert.equal(stale.status, 'STALE_SNAPSHOT')
  assert.equal(stale.capabilityGuidance, undefined)
  f.state.packs.clear()
  f.state.revoked.add(other)
  const denied = await f.discover([tool, other, geoai.tools[0], geoai.packId, 'gis_author_trial'])
  for (const row of denied.capabilityGuidance.slice(0, 2)) {
    assert.equal(row.reasonCode, 'policy_forbidden')
    assert.deepEqual(row.recommendedPacks, [])
    assert.equal(row.recommendedPresets, undefined)
  }
  for (const row of denied.capabilityGuidance.slice(2)) {
    assert.equal(row.reasonCode, 'dev_authorization_required')
    assert.equal(row.nextAction, 'request_separate_dev_authorization')
    assert.deepEqual(row.recommendedPacks, ['gis-pack-geoai-dev'])
  }
})

test('unobserved and unprobed tiers remain distinct from measured host, OCI and GPU failures', async t => {
  const f = await fixture(t)
  const requests = ['core_vector_table', 'oci_sandbox', 'geoai_gpu', 'dev_authoring']
  const expired = await discoverChart(f, { expired: true, requests })
  assert.ok(expired.capabilityGuidance.every(row => row.reasonCode === 'unobserved'))
  const native = await discoverChart(f, { requests })
  assert.equal(native.capabilityGuidance[1].reasonCode, 'not_probed')
  assert.equal(native.capabilityGuidance[2].reasonCode, 'pack_inactive')
  const failed = await discoverChart(f, { mode: 'oci', requests, capabilities: {
    ...chartCapabilities, core_vector_table: blockedTier('SANDBOX_UNAVAILABLE'),
    oci_sandbox: blockedTier('OCI_ENGINE_MISSING'), geoai_gpu: blockedTier('GPU_WORKER_UNAVAILABLE', geoai.packId),
    dev_authoring: blockedTier('DEV_AUTHORIZATION_REQUIRED', geoai.packId),
  } })
  assert.deepEqual(failed.capabilityGuidance.map(row => row.reasonCode),
    ['runtime_unavailable', 'runtime_unavailable', 'runtime_unavailable', 'dev_authorization_required'])
  assert.deepEqual(failed.capabilityGaps.map(row => row.runtime.tier), requests)
  assert.match(failed.capabilityGaps[2].runtime.remediation, /approvedTrainer.*--include-dev --authorize-geoai-dev.*BLOCKED_NO_HW_VRAM_ISOLATION/u)
})

test('absent pack observations cannot establish inactivity or absence, and development stays separate', async t => {
  const f = await fixture(t)
  f.state.packs = undefined
  const unknown = await f.discover([target.id, 'workbench-all', missing, geoai.id])
  assert.deepEqual(unknown.capabilityGuidance.map(row => row.reasonCode),
    ['unobserved', 'unobserved', 'unobserved', 'dev_authorization_required'])
  f.state.packs = new Set([geoai.packId])
  const developer = await f.discover(['workbench-all', 'gis-pack-workbench-all', 'gis-rs-change', geoai.id])
  assert.deepEqual(developer.capabilityGuidance.map(row => row.reasonCode),
    ['policy_forbidden', 'policy_forbidden', 'pack_inactive', 'dev_authorization_required'])
  assert.ok(developer.capabilityGuidance.every(row => !row.recommendedPacks.includes('gis-pack-workbench-all')))
})

test('only independently supplied exact selectors can establish absence', async t => {
  const f = await fixture(t)
  const search = await f.discover(undefined, { text: missing })
  assert.deepEqual(search.candidateCapabilities, [])
  assert.equal(search.capabilityGaps, undefined)
  assert.equal(search.capabilityGuidance, undefined)
  const exact = await f.discover([missing])
  assert.deepEqual(exact.capabilityGaps, [{ capability: missing, status: 'missing' }])
  assert.deepEqual(exact.capabilityGuidance, [
    { capability: missing, reasonCode: 'missing', nextAction: 'request_creation_mode', recommendedPacks: [] },
  ])
  f.state.extensionsConfigured = false
  assert.equal((await f.discover([missing])).capabilityGuidance[0].reasonCode, 'unobserved')
})

test('Chinese and English task phrases discover the same tools without making gap assessments', async t => {
  const f = await fixture(t)
  const scenarios = [
    ['帮我做公交站选址并叠加禁建区', 'Find sites using a buffer and overlay', ['vector.buffer', 'vector.overlay.intersection']],
    ['看一下医院的路网可达性', 'Measure accessibility on the road network', ['network.access', 'network.build']],
    ['从高程模型划分流域并估算洪水淹没', 'Delineate a watershed from the DEM and estimate inundation',
      ['hydro.watershed', 'terrain.derive', 'hydro.flood_scenario']],
    ['两期卫星影像植被和水体变化', 'vegetation index band math change detection',
      ['raster.quality_mask', 'raster.change_detect', 'raster.spectral_index']],
    ['表格清洗合并缺关联键', 'CSV table join', ['dataset.schema_validate', 'dataset.attributes.clean']],
    ['遥感影像先做云掩膜再算植被指数和水体指数', 'Apply cloud QA and calculate NDVI and NDWI',
      ['raster.quality_mask', 'raster.spectral_index']],
    ['用激光雷达点云生成数字地表模型', 'Make a DSM and DTM from LiDAR point clouds with PDAL',
      ['pointcloud.surface', 'gis_ext_pdal.run']],
    ['用 QGIS 排版出图', 'Can you export a map from the QGIS layout?', ['map.export_layout', 'gis.qgis.handover']],
    ['清洗这批脏数据并检查坐标系和拓扑', 'Start with dirty data intake and check CRS and topology',
      ['dataset.schema_validate', 'dataset.attributes.clean', 'vector.reproject', 'vector.topology.validate']],
    ['地理人工智能模型需要显卡训练', 'Plan GPU training for GeoAI', ['geoai.plan_hardware', 'geoai.run_python']],
  ]
  for (const [chinese, english, expected] of scenarios) {
    for (const text of [chinese, english]) {
      const result = await f.discover(undefined, { text })
      const tools = result.candidateCapabilities.flatMap(card => card.tools)
      for (const name of expected) assert.ok(tools.includes(name), `${text}: ${name}`)
      assert.equal(result.capabilityGaps, undefined)
      assert.equal(result.capabilityGuidance, undefined)
    }
  }
})

test('intent expansion and card limits hold without losing literal results or route revocations', async t => {
  const f = await fixture(t)
  const text = '选址 路网 流域 DEM 洪水 NDVI 云掩膜 LiDAR QGIS 脏数据 CRS 拓扑 GPU训练'
  assert.equal(expandIntentTerms(text).size, 16)
  assert.equal(expandIntentTerms('demographics and deallocation').size, 0)
  const expanded = await f.discover(undefined, { text, limit: 1 })
  assert.equal(expanded.candidateCapabilities.length, 1)
  assert.equal(expanded.truncated, true)
  assert.equal(expanded.capabilityGaps, undefined)
  const literal = await f.discover(undefined, { text: 'gis', limit: 20 })
  assert.equal(literal.candidateCapabilities.length, 20)
  assert.equal(literal.truncated, true)
  const direct = await f.discover(undefined, { text: 'gis-geoai-lab', limit: 1 })
  assert.equal(direct.candidateCapabilities[0].id, 'gis-geoai-lab')

  f.state.skills.push('skill-geodata-intake')
  f.register('dataset.schema_validate')
  const intake = await f.discover(undefined, { text: '帮我做数据体检' })
  assert.deepEqual(intake.admittedTools, ['dataset.schema_validate'])
  assert.deepEqual(intake.candidateSkills, ['skill-geodata-intake'])
  f.state.denied.add('dataset.schema_validate')
  const revoked = await f.discover(undefined, { text: '帮我做数据体检' })
  assert.deepEqual(revoked.admittedTools, [])
  assert.ok(revoked.candidateCapabilities.every(card => !card.tools.includes('dataset.schema_validate')))
})

test('Xpra searches show a headless host alternative independently of tool admission', async t => {
  const f = await fixture(t)
  f.register('gis.qgis.handover')
  const processing = 'gis_ext_qgis_processing.run'
  for (const text of ['xpra remote desktop QGIS', '远程桌面打开 QGIS', 'Xpra']) {
    const result = await f.discover(undefined, { text })
    assert.match(result.qgisAlternative, /gis-pack-qgis.*QGIS Mode B.*headless Host/u)
    assert.ok(result.admittedTools.includes('gis.qgis.handover'))
    assert.ok(result.candidateCapabilities.some(row => row.tools.includes(processing)))
    assert.equal(result.capabilityGuidance, undefined)
  }
  f.state.denied.add(processing)
  const denied = await f.discover([processing], { text: 'xpra' })
  assert.equal(denied.capabilityGuidance[0].reasonCode, 'policy_forbidden')
  assert.ok(!denied.candidateCapabilities.some(row => row.tools.includes(processing)))
  assert.equal((await f.discover(undefined, { text: 'water' })).qgisAlternative, undefined)
})
