/** Offline acceptance of the Wave 2 ownership partition and launcher policy. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileProfiles, launcherPatch } from '../compile.mjs'
import { compilePacks, compose } from '../packs.mjs'
import source from '../profiles.json' with { type: 'json' }
import catalog from '../../plugin-catalog/src/catalog.generated.ts'

const packs = compilePacks(source.deferredRemote)
const rows = Object.values(packs)
const all = 'gis-pack-workbench-all'
const dev = 'gis-pack-geoai-dev'
const rs = 'gis-pack-remote-sensing'

test('local packs partition the catalog and exclude remote providers', () => {
  const owned = rows.flatMap(row => [...row.plugins ?? [], ...row.deferred ?? []])
  assert.deepEqual([...owned, ...source.deferredRemote].sort(), catalog.entries.map(row => row.id).sort())
  assert.throws(() => compilePacks([]), /remote/u)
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
  assert.throws(() => launcherPatch(selection, { 'gis-geoai-lab': {} }), /Unselected/u)
  const explicit = compose(packs, [dev], true)
  assert.ok(explicit.tools.includes('geoai.run_python'))
  const preset = launcherPatch(explicit).find(row => row.id === 'preset-gis-core')
  assert.equal(preset.config.plugins.find(row => row.id === 'gis-geoai-lab').disabled, true)
  assert.match(JSON.stringify(launcherPatch(compose(packs, [dev], true))), /agent-plugin-creation/u)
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

test('Windows launcher budgets apply only to built-in settings and leave Linux profiles intact', () => {
  const selection = compose(packs, ['gis-pack-cartography', 'gis-pack-vector-data'])
  const rowsFor = (platform, configs) => launcherPatch(selection, configs, platform)
    .find(row => row.id === 'preset-gis-core').config.plugins
  const windows = rowsFor('win32')
  for (const [id, key] of [['gis-map-production', 'memoryBytes'], ['gis-vector-geometry', 'maxMemoryBytes']]) {
    const config = windows.find(row => row.id === id).config
    assert.equal(config[key], 2 ** 31)
    assert.equal(config.timeoutMs, 60_000)
    const linux = rowsFor('linux').find(row => row.id === id).config
    assert.deepEqual(linux, source.rows[id].config)
    const overrides = { [id]: { ...linux, timeoutMs: 20_000 } }
    assert.deepEqual(rowsFor('win32', overrides).find(row => row.id === id).config,
      rowsFor('linux', overrides).find(row => row.id === id).config)
  }
})
