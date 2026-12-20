/** Offline acceptance of the Wave 2 ownership partition and launcher policy. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileProfiles, launcherPatch } from '../compile.mjs'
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

test('local packs partition the catalog and exclude remote providers', () => {
  const owned = rows.flatMap(row => [...row.plugins ?? [], ...row.deferred ?? []])
  assert.equal(rows.length, 20)
  assert.equal(owned.length, 118)
  assert.equal(catalog.entries.length, 120)
  assert.equal(catalog.entries.reduce((count, row) => count + row.tools.length, 0), 158)
  assert.equal(Object.keys(extensionModules).length, 11)
  assert.equal(extensions.extensions.filter(row => row.status === 'reserved').length, 0)
  assert.deepEqual([...owned, ...source.deferredRemote].sort(), catalog.entries.map(row => row.id).sort())
  assert.throws(() => compilePacks([]), /remote/u)
})

test('raster budgets reach the terrain profile and both launcher platforms', () => {
  const selection = compose(packs, ['gis-pack-terrain-hydro'])
  const profile = compileProfiles()['gis-terrain-hydro'].preset.plugins
  const launcherProfiles = ['linux', 'win32'].map(platform => launcherPatch(selection, {}, platform)
    .find(row => row.id === 'preset-gis-core').config.plugins)
  for (const plugins of [profile, ...launcherProfiles]) {
    const configs = new Map(plugins.map(({ id, config }) => [id, config]))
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
  const profiles = Object.values(compileProfiles())
  assert.ok(profiles.every(row => row.packProfile.modelSkills.length <= 10))
  assert.deepEqual([...new Set(profiles.flatMap(row => row.packProfile.modelSkills).filter(planned))].sort(), expected)
  for (const { id } of geoai) {
    assert.ok(packs[dev].plugins.includes(id))
    assert.ok(developer.plugins.includes(id))
    assert.equal(compose(packs, [all]).plugins.includes(id), false)
    const row = preset.plugins.find(row => row.id === id)
    assert.equal(row.disabled, undefined)
    assert.ok(row.name.endsWith(extensionModules[id].file))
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

test('flagship and every micro-preset exclude free execution and development grants', () => {
  const meta = rows.filter(row => row.packs)
  for (const { id } of meta) {
    const selected = compose(packs, [id], true)
    assert.equal(selected.freeCodeExecution, false)
    assert.equal(selected.enabledPacks.includes(dev), false)
    assert.doesNotMatch(JSON.stringify(launcherPatch(selected)), /geoai-lab|agent-plugin-creation|authoring":true|run_code|tool-shell/u)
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
  assert.equal(preset.config.plugins.find(row => row.id === 'gis-geoai-lab').disabled, true)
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
  assert.deepEqual(patch.find(row => row.id === 'gis-context-bridge').config.deferredTools, mixed.deferredTools)
  assert.ok(patch.find(row => row.id === 'preset-gis-core').config.plugins
    .filter(row => mixed.deferred.includes(row.id)).every(row => row.disabled === true))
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
  for (const plugin of packs[pro].plugins) {
    const row = tools.find(row => row.id === plugin)
    assert.equal(row.disabled, undefined)
    assert.ok(row.config)
  }
  assert.equal(tools.find(row => row.id === 'gis-map-production').config.cartography, true)
  assert.equal(compileProfiles()['gis-core'].preset.plugins.find(row => row.id === 'gis-map-production').config.cartography, undefined)
  assert.doesNotMatch(JSON.stringify(map), /gis-qgis-studio|gis-ext-qgis-processing|mcp-qgis-desktop/u)
  const selected = compose(packs, [qgis])
  assert.deepEqual(selected.mcpConnectors, ['mcp-qgis-desktop'])
  assert.deepEqual(packs[qgis].plugins.toSorted(), ['gis-ext-qgis-processing', 'gis-qgis-layout-bridge', 'gis-qgis-studio'])
  assert.ok(compose(packs, [all]).enabledPacks.includes(qgis))
  const patch = launcherPatch(selected)
  const hosts = patch.flatMap(row => row.insert ?? [])
  assert.match(hosts.find(row => row.id === 'gis-qgis-studio').name, /qgis-studio\/lib\/index\.js$/u)
  assert.match(hosts.find(row => row.id === 'gis-qgis-layout-bridge').name, /qgis-studio\/lib\/layout-bridge\.js$/u)
  const bridge = patch.find(row => row.id === 'gis-plugin-activation').config.entries.find(row => row.id === 'gis-qgis-layout-bridge')
  assert.deepEqual(bridge.requires, ['gis-qgis-studio'])
  const processing = rows => rows.find(row => row.id === 'preset-gis-core').config.plugins.find(row => row.id === 'gis-ext-qgis-processing')
  assert.equal(processing(patch).disabled, true)
  assert.equal(processing(launcherPatch(selected, { 'gis-ext-qgis-processing': {} })).disabled, undefined)
  assert.doesNotMatch(JSON.stringify(patch), /gis-map-production|mcp-qgis-desktop/u)
})

void test('Windows launcher budgets apply only to built-in settings and leave Linux profile limits intact', () => {
  const selection = compose(packs, [pro, 'gis-pack-vector-data'])
  const rowsFor = (platform, configs) => launcherPatch(selection, configs, platform)
    .find(row => row.id === 'preset-gis-core').config.plugins
  const windows = rowsFor('win32')
  for (const [id, key] of [['gis-map-production', 'memoryBytes'], ['gis-vector-geometry', 'maxMemoryBytes']]) {
    const config = windows.find(row => row.id === id).config
    assert.equal(config[key], 2 ** 31)
    assert.equal(config.timeoutMs, 60_000)
    const linux = rowsFor('linux').find(row => row.id === id).config
    assert.equal(linux[key], source.rows[id].config[key])
    assert.equal(linux.timeoutMs, source.rows[id].config.timeoutMs)
    const overrides = { [id]: { ...linux, timeoutMs: 20_000 } }
    assert.deepEqual(rowsFor('win32', overrides).find(row => row.id === id).config,
      rowsFor('linux', overrides).find(row => row.id === id).config)
  }
})
