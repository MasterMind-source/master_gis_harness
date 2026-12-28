/** Offline acceptance of GIS pack ownership and profile activation. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { fileURLToPath } from 'node:url'
import { compileLibraryIndex, compileProfiles, launcherPatch } from '../compile.mjs'
import { compilePacks, compose } from '../packs.mjs'
import source from '../profiles.json' with { type: 'json' }
import catalog from '../../plugin-catalog/src/catalog.generated.ts'
import extensions from '../../plugin-catalog/v8-extensions.json' with { type: 'json' }
import { extensionModules } from '../../plugin-catalog/src/catalog.generated.ts'

const packs = compilePacks(source.deferredRemote)
const rows = Object.values(packs)
const all = 'gis-pack-workbench-all'
const dev = 'gis-pack-geoai-dev'
const rs = 'gis-pack-remote-sensing'
const pro = 'gis-pack-cartography-pro'
const alias = 'gis-pack-cartography'
const qgis = 'gis-pack-qgis'
const profiles = compileProfiles()
const entries = new Map(catalog.entries.map(entry => [entry.id, entry]))
const bridgeFor = (patch) => patch.flatMap(row => row.insert ?? [row]).find(row => row.id === 'gis-context-bridge').config
const bundleRoot = new URL('../../../bundle/', import.meta.url)
const stockWebPatch = new URL('web-app/cordis.patch.yml', bundleRoot)

test('GIS profiles share Plugin Manager only with activation, including after pack selection', () => {
  const launcher = launcherPatch(compose(packs, [all]))
  for (const [id, { patch }] of Object.entries(profiles)) {
    const rows = [...patch, ...id === 'gis-core' ? launcher : []].flatMap(row => row.insert ?? [row])
    const manager = rows.findLast(row => row.id === 'plugin-manager')
    const disabled = Function('ctx', 'return ' + manager.disabled.expression)
    assert.equal(disabled({ get: () => undefined }), true, id)
    assert.equal(disabled({ get: () => ({ startedBundles: ['@deepseek-ai/dsh-' + id] }) }), false, id)
    assert.equal(manager.isolate.connection, true, id)
    const scoped = rows.filter(row => row.isolate?.pluginManager)
    assert.deepEqual(scoped.map(row => row.id).sort(), ['gis-plugin-activation', 'plugin-manager'], id)
    assert.ok(scoped.every(row => row.isolate.pluginManager === 'gis-plugin-activation'), id)
    assert.ok(!rows.some(row => ['ui-plugin-manager', 'tool-plugin-manager'].includes(row.id)), id)
  }
})

test('every shipped GIS preset anchors the bundle version and the active pack revision', () => {
  assert.equal(Object.keys(profiles).length, 5)
  for (const [id, { patch, bundle }] of Object.entries(profiles)) {
    const bridge = bridgeFor(patch)
    const activation = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'gis-plugin-activation')
    assert.equal(bridge.bundleVersion, source.version, id)
    assert.equal(bridge.bundleVersion, bundle.version, id)
    assert.match(bridge.packRevision, /^[a-f0-9]{64}$/u, id)
    assert.equal(bridge.packRevision, activation.config.revision, id)
  }
})

test('every GIS preset and launcher overlay enable the public web tools and approved dataset downloads', () => {
  assert.deepEqual(Object.keys(profiles).sort(),
    ['gis-3d-survey', 'gis-core', 'gis-dev-authoring', 'gis-remote-sensing', 'gis-terrain-hydro'])
  const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar' })])
  const base = load(readFileSync(new URL('base/cordis.patch.yml', bundleRoot), 'utf8'), { schema })
  const web = load(readFileSync(stockWebPatch, 'utf8'), { schema })
  const inherited = new Map(base.flatMap(row => row.insert ?? [row]).map(row => [row.id, row]))
  for (const { id, ...fields } of web.flatMap(row => row.insert ?? [row])) {
    inherited.set(id, { ...inherited.get(id), ...fields })
  }
  assert.equal(inherited.get('tool-web').disabled, true)
  assert.equal(inherited.get('tool-web').config.fetch, true)

  const selection = compose(packs, [all])
  const overlays = ['linux', 'win32'].map(platform => {
    const patch = launcherPatch(selection, {}, platform)
    return [`launcher (${platform})`, { patch, preset: patch.find(row => row.id === 'preset-gis-core').config }]
  })
  for (const [id, { patch, preset, dependencies }] of [...Object.entries(profiles), ...overlays]) {
    const overrides = new Map(patch.map(row => [row.id, row]))
    for (const key of ['web', 'web-search-deepseek', 'web-fetch-http', 'tool-web']) {
      const row = overrides.get(key)
      assert.equal(row?.disabled, false, `${id}: ${key}`)
      assert.equal(row.name, inherited.get(key).name, `${id}: ${key}`)
      if (dependencies) assert.equal(dependencies[row.name], 'workspace:*', `${id}: ${row.name}`)
    }
    assert.deepEqual(overrides.get('web').config, { searchProvider: 'deepseek-official', fetchProvider: 'http' }, id)
    assert.equal(overrides.get('web-search-deepseek').config.proxyLocked, true, id)
    assert.equal(overrides.get('web-fetch-http').config.publicOnly, true, id)
    const disabled = ['web-deepseek-api', 'tool-bash', 'tool-pwsh', 'ptc-runtime']
    for (const key of disabled) {
      assert.equal(overrides.get(key)?.disabled, true, `${id}: ${key}`)
      assert.ok(!preset.plugins.some(row => row.id === key), `${id}: ${key} in preset plugins`)
    }

    const policy = preset.plugins.find(row => row.id === 'gis-workbench-policy')
    assert.ok(policy && !policy.disabled, id)
    assert.equal(policy.config.workspaceRoot.expression, 'process.env.GIS_WORKSPACE_ROOT ?? process.cwd()', id)
    assert.equal(policy.config.publicDatasetDownload?.timeoutMs, 30_000, id)
    for (const key of ['approval', 'ui-approval']) {
      const row = inherited.get(key)
      assert.ok(row?.name && !row.disabled, `${id}: ${key}`)
      assert.equal(overrides.has(key), false, `${id}: ${key} override`)
    }
  }
})

test('stock Web patch retains its byte-for-byte baseline', () => {
  const digest = createHash('sha256').update(readFileSync(stockWebPatch)).digest('hex')
  assert.equal(digest, '46f0a9600c551a20663062f9eb7c80c852015b6226032022bd0ccbc2a09e3f73')
})

test('local packs partition the catalog and exclude remote providers', () => {
  const owned = rows.flatMap(row => [...row.plugins ?? [], ...row.deferred ?? []])
  assert.equal(rows.length, 20)
  assert.equal(owned.length, 118)
  assert.equal(catalog.entries.length, 120)
  assert.deepEqual(['core', 'lib', 'cloud'].map(source => catalog.entries.filter(entry => entry.source === source).length),
    [30, 88, 2])
  assert.equal(catalog.entries.reduce((count, row) => count + row.tools.length, 0), 158)
  assert.equal(Object.keys(extensionModules).length, 11)
  assert.equal(extensions.extensions.filter(row => row.status === 'reserved').length, 0)
  assert.deepEqual([...owned, ...source.deferredRemote].sort(), catalog.entries.map(row => row.id).sort())
  assert.throws(() => compilePacks([]), /remote/u)
})

test('the offline lock links GIS bundles and history dependencies to their declared workspaces', () => {
  const root = new URL('../../../../', import.meta.url)
  const { importers } = load(readFileSync(new URL('pnpm-lock.yaml', root), 'utf8'))
  const owners = [...Object.keys(profiles).map(id => `packages/bundle/${id}`),
    'packages/preset/gis-context-bridge', 'packages/llm/token-meter']
  for (const owner of owners) {
    const base = new URL(owner + '/', root)
    const declared = JSON.parse(readFileSync(new URL('package.json', base), 'utf8'))
    for (const section of ['dependencies', 'devDependencies']) {
      const locked = importers[owner][section]
      const deps = Object.entries(declared[section]).filter(([name]) => !Object.hasOwn(declared.dependencies, name)
        || section === 'dependencies')
      assert.deepEqual(Object.keys(locked).sort(), deps.map(([name]) => name).sort())
      for (const [name, range] of deps) {
        if (!range.startsWith('workspace:')) continue
        const { specifier, version } = locked[name]
        if (range === 'workspace:*') assert.equal(specifier, range)
        assert.match(version, /^link:/u)
        const target = new URL(version.slice(5) + '/package.json', base)
        assert.equal(JSON.parse(readFileSync(target, 'utf8')).name, name)
      }
    }
  }
})

test('the default composition declares all core entries and its runtime closure contains no library or developer packages', () => {
  const core = profiles['gis-core']
  const hosts = core.patch.flatMap(row => row.insert ?? [])
  const expected = catalog.entries.filter(entry => entry.source === 'core').map(entry => entry.id)
  const inventory = hosts.find(row => row.id === 'gis-plugin-activation').config.entries.map(entry => entry.id)
  assert.equal(expected.length, 30)
  assert.deepEqual(inventory, expected)
  const authoring = 'gis-agent-plugin-creation'
  assert.deepEqual(core.bundle.includes_plugins.toSorted(), expected.filter(id => id !== authoring))
  assert.deepEqual(core.bundle.optional_plugins, [])
  assert.equal(bridgeFor(core.patch).deferredTools, undefined)

  const root = fileURLToPath(new URL('../../../../', import.meta.url))
  const manifests = new Map(globSync('packages/*/*/package.json', { cwd: root }).map(path => {
    const manifest = JSON.parse(readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8'))
    return [manifest.name, manifest]
  }))
  const pending = new Set(Object.keys(core.dependencies))
  for (const name of pending) {
    const manifest = manifests.get(name)
    if (!manifest) continue
    Object.keys(manifest.dependencies ?? {}).forEach(dep => pending.add(dep))
    Object.keys(manifest.peerDependencies ?? {}).filter(dep => !manifest.peerDependenciesMeta?.[dep]?.optional)
      .forEach(dep => pending.add(dep))
  }
  const forbidden = catalog.entries.filter(entry => entry.source === 'lib' || entry.requiresSeparateAuthorization)
  assert.deepEqual(forbidden.filter(entry => pending.has(entry.packageName)), [])
})

test('developer extension trust reaches activation, codecs and selected QGIS Processing', () => {
  const storeRoot = '/var/lib/gis/dev-extensions/store'
  const publicKeyPath = '/var/lib/gis/dev-extensions/ed25519-public.pem'
  const extensions = { storeRoot, publicKeyPath, revocationPublicKeyPath: publicKeyPath, trustDomain: 'local-authoring' }
  const storage = { extensions, keyDirectory: '/var/lib/gis/dev-extensions/keys' }
  const qgisTrust = {
    extensionStoreRoot: storeRoot, extensionPublicKeyPath: publicKeyPath, extensionTrustDomain: 'local-authoring',
    extensionRevocationPublicKeyPath: publicKeyPath,
  }
  function rows(choices, configs = {}, storageConfig) {
    const patch = launcherPatch(compose(packs, choices, true), configs, 'linux', storageConfig)
    const preset = patch.find(row => row.id === 'preset-gis-core').config.plugins
    const activation = patch.find(row => row.id === 'gis-plugin-activation').config
    const io = preset.find(row => row.id === 'gis-io-convert')
    const processing = preset.find(row => row.id === 'gis-ext-qgis-processing')
    const author = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'gis-agent-plugin-creation')
    return { activation, io, processing, author }
  }
  const ordinary = rows([qgis])
  assert.equal(ordinary.activation.extensions, undefined)
  assert.equal(ordinary.io.config.extensions, undefined)
  assert.equal(ordinary.processing.config.extensionStoreRoot, undefined)
  assert.equal(ordinary.author, undefined)
  assert.throws(() => rows([qgis], {}, storage), /requires authorization/u)

  const developer = rows([dev], {}, storage)
  assert.deepEqual(developer.author.config.devExtensions, storage)
  assert.deepEqual(developer.activation.extensions, extensions)
  assert.deepEqual(developer.io.config.extensions, extensions)
  assert.deepEqual(developer.io.disabled, ordinary.io.disabled)
  assert.deepEqual(developer.processing, ordinary.processing)

  const mixed = rows([dev, qgis], {}, storage)
  assert.deepEqual(mixed.processing.config, { ...ordinary.processing.config, ...qgisTrust })
  assert.deepEqual(mixed.processing.disabled, ordinary.processing.disabled)
  const ioConfig = { runtimeManifest: '/var/lib/gis/io.json', extensions: { storeRoot: 'deployment-override' } }
  const processingConfig = { executable: '/usr/bin/qgis_process', extensionStoreRoot: 'deployment-override' }
  const configured = rows([dev, qgis], { 'gis-io-convert': ioConfig, 'gis-ext-qgis-processing': processingConfig }, storage)
  const literal = config => 'JSON.parse(' + JSON.stringify(JSON.stringify(config)) + ')'
  assert.equal(configured.io.config.expression, literal({ ...ioConfig, extensions }))
  assert.equal(configured.processing.config.expression, literal({ ...processingConfig, ...qgisTrust }))
  assert.equal(configured.io.disabled, undefined)
  assert.equal(configured.processing.disabled, undefined)
  assert.doesNotMatch(JSON.stringify([mixed.activation, mixed.io, mixed.processing]), /keyDirectory/u)
})

test('the library index preserves canonical module exports, contracts and exclusive pack tiers', async () => {
  const { domains } = await compileLibraryIndex()
  const deferred = new Set(rows.flatMap(row => row.deferred ?? []))
  assert.equal(domains.length, 88)
  assert.deepEqual(domains.filter(row => row.deferred).map(row => row.id).sort(), [...deferred].sort())
  assert.equal(domains.flatMap(row => row.contracts).length, 67)
  for (const domain of domains) {
    const entry = entries.get(domain.id)
    assert.equal(entry.source, 'lib')
    assert.equal(domain.moduleSpecifier, extensionModules[domain.id]?.specifier ?? entry.packageName)
    assert.equal(domain.requiresIsolatedMount, entry.requiresIsolatedMount === true)
    assert.equal(domain.requiresSeparateAuthorization, domain.packId === dev)
    assert.ok((domain.deferred ? packs[domain.packId].deferred : packs[domain.packId].plugins).includes(domain.id))
    assert.deepEqual(domain.tools, entry.tools)
    assert.ok(domain.contracts.every(contract => domain.tools.includes(contract.toolName)))
  }
})

test('each business profile lists thematic tools and dependencies without any eager library registration', () => {
  for (const [id, profile] of Object.entries(profiles).filter(([id]) => id !== 'gis-core')) {
    const bridge = bridgeFor(profile.patch)
    const activeRows = profile.patch.flatMap(row => row.insert ?? [])
    const mapped = activeRows.find(row => row.id === 'gis-plugin-activation').config.entries
    const statics = [...activeRows, ...profile.preset.plugins]
    const thematicIds = profile.bundle.optional_plugins
    assert.ok(thematicIds.length > 0)
    assert.deepEqual(bridge.deferredTools, thematicIds.flatMap(id => entries.get(id).tools).sort())
    const staticIds = new Set(statics.map(row => row.id))
    assert.ok(statics.every(row => entries.get(row.id)?.source !== 'lib'))
    for (const plugin of thematicIds) {
      assert.ok(!staticIds.has(plugin))
      assert.equal(profile.dependencies[entries.get(plugin).packageName], 'workspace:*')
      assert.ok(mapped.some(row => row.id === plugin))
    }
    assert.equal(Boolean(bridge.thematicActivation.hasSeparateAuthorization), id === 'gis-dev-authoring')
    assert.equal(staticIds.has('gis-agent-plugin-creation'), id === 'gis-dev-authoring')
  }
  const devProfile = profiles['gis-dev-authoring']
  const authorization = bridgeFor(devProfile.patch).thematicActivation.hasSeparateAuthorization.expression
  const grant = env => Function('process', 'return ' + authorization)({ env })
  assert.equal(grant({})(null, { id: 'gis-geoai-lab' }), false)
  assert.equal(grant({ GIS_AUTHORIZE_GEOAI_DEV: '1' })(null, { id: 'gis-geoai-lab' }), true)
  assert.equal(grant({ GIS_AUTHORIZE_GEOAI_DEV: '1' })(null, { id: 'gis-map-production' }), false)
  const mapping = devProfile.patch.flatMap(row => row.insert ?? [])
    .find(row => row.id === 'gis-plugin-activation').config.entries
  assert.deepEqual(mapping.find(row => row.id === 'gis-geoai-vision-guide').requires, ['gis-hardware-advisor'])
})

test('raster budgets reach the terrain profile and both launcher platforms', () => {
  const selection = compose(packs, ['gis-pack-terrain-hydro'])
  const profile = profiles['gis-terrain-hydro']
  const launcherProfiles = ['linux', 'win32'].map(platform => launcherPatch(selection, {}, platform))
  const configurations = [
    [profile.preset.plugins, bridgeFor(profile.patch)],
    ...launcherProfiles.map(patch => [patch.find(row => row.id === 'preset-gis-core').config.plugins, bridgeFor(patch)]),
  ]
  for (const [plugins, bridge] of configurations) {
    const configs = new Map([...plugins.map(({ id, config }) => [id, config]),
      ...Object.entries(bridge.thematicActivation.pluginConfigs)])
    const inspection = configs.get('gis-raster-io')
    const statistics = configs.get('gis-raster-statistics')
    const surface = configs.get('gis-terrain-surface-model')
    assert.equal(inspection.memoryTierGiB, 1)
    assert.equal(inspection.memoryBytes, 2 ** 30)
    assert.equal(inspection.maxFileBytes, 512 * 2 ** 20)
    assert.equal(inspection.maxCells, 100_000_000)
    assert.equal(statistics.memoryBytes, 2 ** 31)
    assert.equal(statistics.maxFileBytes, 512 * 2 ** 20)
    assert.equal(statistics.maxCells, Number.MAX_SAFE_INTEGER)
    assert.equal(surface.memoryBytes, 2 ** 32)
  }
})

test('the change-detection launcher configures raster algebra in the Session workspace', () => {
  const selection = compose(packs, ['gis-pack-scenario-change-detection'])
  const bridge = bridgeFor(launcherPatch(selection, {}, 'linux'))
  assert.ok(bridge.deferredTools.includes('raster.algebra'))
  assert.deepEqual(bridge.thematicActivation.pluginConfigs['gis-raster-algebra'], {
    python: { expression: "process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'" },
    trustedRoots: [{ expression: 'process.env.GIS_WORKSPACE_ROOT ?? process.cwd()' }],
    maxFileBytes: 512 * 2 ** 20,
    maxCells: 100_000_000,
    memoryBytes: 2 ** 30,
    memoryTierGiB: 1,
    maxTempBytes: 256 * 2 ** 20,
    timeoutMs: 120_000,
  })
})

test('GeoAI planning tools and on-demand guides have bounded profile and pack admission', () => {
  const geoai = extensions.extensions.filter(row => row.stage === 3)
  const developer = compose(packs, [dev], true)
  const patch = launcherPatch(developer)
  const preset = patch.find(row => row.id === 'preset-gis-core').config
  const modelSkills = preset.plugins.find(row => row.id === 'tool-skill').config.modelSkillAllowlist
  const bundledSkills = preset.plugins.find(row => row.id === 'skill-gis-bundled').config.allowlist
  const expected = geoai.flatMap(row => row.skills).sort()
  assert.equal(expected.length, 5)
  const planned = name => name.startsWith('skill-geoai-')
  assert.deepEqual(modelSkills.filter(planned).sort(), expected)
  assert.deepEqual(bundledSkills.filter(planned).sort(), expected)
  assert.deepEqual(patch.find(row => row.id === 'gis-context-bridge').config.modelSkillAllowlist, modelSkills)
  assert.equal(modelSkills.length, 10)
  const legacy = Object.values(profiles)
  assert.ok(legacy.every(row => row.packProfile.modelSkills.length <= 10))
  assert.deepEqual([...new Set(legacy.flatMap(row => row.packProfile.modelSkills).filter(planned))].sort(), expected)
  const bridge = bridgeFor(patch)
  for (const { id } of geoai) {
    assert.ok(packs[dev].plugins.includes(id))
    assert.ok(developer.plugins.includes(id))
    assert.equal(compose(packs, [all]).plugins.includes(id), false)
    assert.ok(!preset.plugins.some(row => row.id === id))
    assert.ok(entries.get(id).tools.every(tool => bridge.deferredTools.includes(tool)))
    assert.ok(bridge.thematicActivation.resolvePlugin.expression.includes(extensionModules[id].file))
  }
  assert.deepEqual(developer.tools.filter(name => name.startsWith('geoai.')).sort(),
    ['geoai.plan_hardware', 'geoai.run_python', 'geoai.scaffold_tabular', 'geoai.scaffold_vision'])
})

test('Stage 1 asset, hardware and Workflow plugins mount at Host scope with foundation ownership', () => {
  const selected = compose(packs, [all])
  const asset = 'gis-asset-registry'
  const advisor = 'gis-hardware-advisor'
  const workflow = 'gis-workflow-dag'
  assert.ok(packs['gis-pack-foundation'].plugins.includes(asset))
  assert.ok(packs['gis-pack-foundation'].plugins.includes(advisor))
  assert.ok(packs['gis-pack-foundation'].plugins.includes(workflow))
  assert.equal(selected.tools.filter(name => name.startsWith('gis.workflow.')).length, 9)
  assert.ok(selected.tools.includes('gis.asset.list'))
  assert.ok(selected.tools.includes('gis_hardware_advise'))
  const core = compileProfiles()['gis-core']
  const rows = core.patch.flatMap(row => row.insert ?? [])
  assert.equal(rows.find(row => row.id === advisor).name, '@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor')
  assert.equal(rows.find(row => row.id === workflow).name, '@deepseek-ai/dsh-gis-agent-planning/workflow-dag')
  assert.ok(rows.find(row => row.id === 'gis-plugin-activation').config.entries.some(entry => entry.id === workflow))
  assert.match(rows.find(row => row.id === asset).disabled.expression, /GIS_ASSET_IMPORT_ROOT/u)
  assert.equal(core.dependencies['@deepseek-ai/dsh-gis-sandbox-runner'], 'workspace:*')
  assert.equal(core.preset.plugins.some(row => row.id === asset || row.id === advisor), false)
  const config = { root: '/var/lib/gis/assets', importRoot: '/var/lib/gis/imports' }
  const override = launcherPatch(selected, { [asset]: config }).find(row => row.id === asset)
  assert.equal(override.disabled, false)
  assert.equal(override.config.expression, 'JSON.parse(' + JSON.stringify(JSON.stringify(config)) + ')')
})

test('Web launch overlays admit runtime settings only for selected plugins with their required fields', () => {
  const selection = compose(packs, ['gis-pack-3d-pointcloud', rs])
  const workspaceRoot = '/var/lib/gis/workspace'
  const configs = {
    'gis-3d-conversion': { workspaceRoot, datasets: [], frames: [], surfaces: [] },
    'gis-rs-spectral': { workspaceRoot, memoryTierGiB: 1, assets: [] },
    'gis-3d-web': { workspaceRoot, inputs: [] },
    'gis-io-convert': { workspaceRoot, runtimeManifest: '/var/lib/gis/runtime.json' },
    'gis-asset-registry': { importRoot: '/var/lib/gis/imports' },
  }
  const builtIn = launcherPatch(selection)
  const gates = bridgeFor(builtIn).thematicActivation.isRevoked.expression
  assert.match(gates, /!process.env.GIS_3D_DATASETS \|\| !process.env.GIS_3D_FRAMES \|\| !process.env.GIS_3D_SURFACES/u)
  assert.match(gates, /!process.env.GIS_RS_APPROVED_ASSETS/u)
  assert.match(gates, /!process.env.GIS_3D_WEB_INPUTS/u)
  const io = patch => patch.find(row => row.id === 'preset-gis-core').config.plugins.find(row => row.id === 'gis-io-convert')
  assert.match(io(builtIn).disabled.expression, /!process.env.GIS_IO_RUNTIME_MANIFEST/u)

  const patch = launcherPatch(selection, configs)
  const thematic = bridgeFor(patch).thematicActivation
  assert.equal(thematic.isRevoked, undefined)
  assert.equal(io(patch).disabled, undefined)
  const literal = config => 'JSON.parse(' + JSON.stringify(JSON.stringify(config)) + ')'
  for (const id of ['gis-3d-conversion', 'gis-rs-spectral', 'gis-3d-web']) {
    assert.equal(thematic.pluginConfigs[id].expression, literal(configs[id]))
  }
  assert.equal(io(patch).config.expression, literal(configs['gis-io-convert']))
  assert.equal(patch.find(row => row.id === 'gis-asset-registry').config.expression, literal(configs['gis-asset-registry']))
  for (const id of Object.keys(configs)) {
    assert.throws(() => launcherPatch(selection, { [id]: { workspaceRoot } }), /Missing Web runtime configuration/u)
  }
  assert.throws(() => launcherPatch(compose(packs, [rs]), { 'gis-3d-web': configs['gis-3d-web'] }), /Unselected/u)
  assert.throws(() => launcherPatch(selection, { '3d-web': configs['gis-3d-web'] }), /Unselected/u)
  assert.throws(() => launcherPatch(selection, []), /Invalid pack configuration/u)
})

test('flagship and every micro-preset exclude free execution and development grants', () => {
  const meta = rows.filter(row => row.packs)
  for (const { id } of meta) {
    const selected = compose(packs, [id], true)
    assert.equal(selected.freeCodeExecution, false)
    assert.equal(selected.enabledPacks.includes(dev), false)
    const patch = launcherPatch(selected)
    assert.doesNotMatch(JSON.stringify(patch.filter(row => row.id !== 'gis-plugin-activation')),
      /geoai-lab|agent-plugin-creation|authoring":true|run_code|tool-shell|hasSeparateAuthorization/u)
  }
  const selection = compose(packs, [all])
  const entitled = rows.filter(row => row.plugins && !row.requiresSeparateAuthorization)
    .flatMap(row => [...row.plugins, ...row.deferred ?? []]).sort()
  assert.deepEqual([...selection.plugins, ...selection.deferred].sort(), entitled)
  assert.throws(() => compose(packs, [all, dev], true), /authorization/u)
  assert.throws(() => compose(packs, [dev]), /authorization/u)
  assert.throws(() => launcherPatch(selection, { 'gis-agent-plugin-creation': {} }), /Unselected/u)
  assert.throws(() => compose(packs, source.deferredRemote), /Unknown/u)
  const freeCodeExecutionFlagship = selection.freeCodeExecution
  assert.equal(freeCodeExecutionFlagship, false)
  assert.equal(selection.tools.includes('geoai.run_python'), false)
  for (const [owner, name] of [['gis-plugin-activation', 'gis_extension_run_operator'], ['gis-io-convert', 'gis_format_decode']]) {
    assert.ok(packs['gis-pack-foundation'].plugins.includes(owner))
    assert.ok(catalog.entries.find(row => row.id === owner).tools.includes(name))
    assert.ok(selection.tools.includes(name))
  }
  assert.throws(() => launcherPatch(selection, { 'gis-geoai-lab': {} }), /Unselected/u)
  const explicit = compose(packs, [dev], true)
  assert.ok(explicit.tools.includes('geoai.run_python'))
  const preset = launcherPatch(explicit).find(row => row.id === 'preset-gis-core')
  assert.ok(!preset.config.plugins.some(row => row.id === 'gis-geoai-lab'))
  assert.ok(bridgeFor(launcherPatch(explicit)).deferredTools.includes('geoai.run_python'))
  const developerHosts = launcherPatch(explicit).flatMap(row => row.insert ?? [])
  assert.ok(developerHosts.some(row => row.id === 'gis-agent-plugin-creation'))
  assert.ok(!preset.config.plugins.some(row => row.id === 'gis-agent-plugin-creation'))
})

test('selections are order independent and remote sensing defers only the 15 thematic plugins', () => {
  const vector = 'gis-pack-vector-data'
  const mixed = compose(packs, [vector, rs])
  assert.deepEqual(compose(packs, [rs, vector, rs]), mixed)
  assert.notEqual(compose(packs, [rs]).revision, mixed.revision)
  assert.equal(packs[rs].plugins.length, 15)
  assert.equal(mixed.deferred.length, 15)
  assert.ok(mixed.deferred.every(id => id.startsWith('gis-rs-app-')))
  assert.equal(mixed.deferredTools.length, 15)
  assert.ok(mixed.tools.includes('raster.reference_mask.prepare'))
  assert.ok(mixed.tools.includes('raster.classification.agreement'))
  assert.ok(mixed.deferredTools.every(name => !mixed.tools.includes(name)))
  const patch = launcherPatch(mixed)
  assert.deepEqual(bridgeFor(patch).deferredTools,
    [...mixed.plugins.filter(id => entries.get(id).source === 'lib').flatMap(id => entries.get(id).tools), ...mixed.deferredTools].sort())
  assert.ok(patch.find(row => row.id === 'preset-gis-core').config.plugins
    .every(row => entries.get(row.id)?.source !== 'lib'))
})

void test('compatibility resolves directly to the same flat cartography suite', () => {
  assert.ok(rows.every(row => (row.packs ?? []).includes(alias) === false))
  assert.deepEqual(compose(packs, [alias, pro]), compose(packs, [pro]))
  assert.deepEqual(packs[pro].plugins.toSorted(), [
    'gis-map-assets', 'gis-map-atlas', 'gis-map-compliance', 'gis-map-labeling', 'gis-map-layout',
    'gis-map-production', 'gis-map-statistics', 'gis-map-styling',
  ])
  for (const id of ['gis-pack-scenario-parcel-map', 'gis-pack-scenario-watershed-map', all]) {
    assert.ok(packs[id].packs.includes(pro))
  }
})

void test('pack selection enables reviewed cartography configs and keeps QGIS connector and Processing opt-in', () => {
  const choice = compose(packs, [pro])
  const map = launcherPatch(choice)
  const tools = map.find(row => row.id === 'preset-gis-core').config.plugins
  const configs = bridgeFor(map).thematicActivation.pluginConfigs
  for (const plugin of packs[pro].plugins) {
    assert.ok(!tools.some(row => row.id === plugin))
    assert.ok(configs[plugin])
  }
  assert.equal(configs['gis-map-production'].cartography, true)
  assert.ok(!profiles['gis-core'].preset.plugins.some(row => row.id === 'gis-map-production'))
  assert.doesNotMatch(JSON.stringify(map), /mcp-qgis-desktop/u)
  const selected = compose(packs, [qgis])
  assert.deepEqual(selected.mcpConnectors, ['mcp-qgis-desktop'])
  assert.deepEqual(packs[qgis].plugins.toSorted(), ['gis-ext-qgis-processing', 'gis-qgis-layout-bridge', 'gis-qgis-studio'])
  assert.ok(compose(packs, [all]).enabledPacks.includes(qgis))
  const patch = launcherPatch(selected)
  const hosts = patch.find(row => row.id === 'qgis-core-hosts').config
  assert.match(hosts.find(row => row.id === 'gis-qgis-studio').name, /qgis-studio\/lib\/index\.js$/u)
  assert.match(hosts.find(row => row.id === 'gis-qgis-layout-bridge').name, /qgis-studio\/lib\/layout-bridge\.js$/u)
  const bridge = patch.find(row => row.id === 'gis-plugin-activation').config.entries.find(row => row.id === 'gis-qgis-layout-bridge')
  assert.deepEqual(bridge.requires, ['gis-qgis-studio'])
  const processing = rows => rows.find(row => row.id === 'preset-gis-core').config.plugins.find(row => row.id === 'gis-ext-qgis-processing')
  assert.match(processing(patch).disabled.expression, /GIS_QGIS_PROCESSING_SHA256/u)
  assert.equal(processing(launcherPatch(selected, { 'gis-ext-qgis-processing': {} })).disabled, undefined)
  assert.doesNotMatch(JSON.stringify(patch), /gis-map-production|mcp-qgis-desktop/u)
})

void test('Windows launcher budgets apply only to built-in settings and leave Linux profile limits intact', () => {
  const selection = compose(packs, [pro, 'gis-pack-vector-data'])
  const configsFor = (platform, configs) => {
    const patch = launcherPatch(selection, configs, platform)
    return Object.fromEntries([
      ...patch.find(row => row.id === 'preset-gis-core').config.plugins.map(({ id, config }) => [id, config]),
      ...Object.entries(bridgeFor(patch).thematicActivation.pluginConfigs),
    ])
  }
  const windows = configsFor('win32')
  for (const [id, key] of [['gis-map-production', 'memoryBytes'], ['gis-vector-geometry', 'maxMemoryBytes']]) {
    const config = windows[id]
    assert.equal(config[key], 2 ** 31)
    assert.equal(config.timeoutMs, 60_000)
    const linux = configsFor('linux')[id]
    assert.equal(linux[key], source.rows[id].config[key])
    assert.equal(linux.timeoutMs, source.rows[id].config.timeoutMs)
    const overrides = { [id]: { ...linux, timeoutMs: 20_000 } }
    assert.deepEqual(configsFor('win32', overrides)[id], configsFor('linux', overrides)[id])
  }
})
