/** Targeted source tests for the classification and registered cartography tools. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { classifyNumericSeries } from '@deepseek-ai/dsh-gis-map-statistics'
import { compileStyle } from '../src/style-spec.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('all four graduated methods preserve class and missing-value semantics', () => {
  const palette = ['#102030', '#304050', '#506070', '#708090'].map(color => ({ color }))
  const values = [null, -999, -10, -10, -2, 0, 2, 4, 10, 11, 90, 175]
  for (const method of ['equal', 'quantile', 'jenks', 'stddev']) {
    const expected = classifyNumericSeries(values, { method, k: 4, nodata: -999 })
    const layer = { id: 'heat', kind: 'graduated', geometry: 'polygon', field: 'temperature',
      values, nodata: -999, method, k: 4, symbols: palette }
    const compiled = compileStyle([layer]).layers[0]
    assert.deepEqual(compiled.classes.map(({ lower, upper, upperInclusive, count }) => [lower, upper, upperInclusive, count]),
      expected.classes.map(({ lower, upper, upperInclusive, count }) => [lower, upper, upperInclusive, count]))
    assert.equal(compiled.nodata, -999)
    assert.equal(Object.hasOwn(compiled, 'values'), false)
  }
  assert.throws(() => compileStyle([{ id: 'a', kind: 'rgb', red: 0, green: 2, blue: 3 }]), { code: 'INVALID_STYLE' })
})

test('Loader registers both plugins and publishes style and layout artifacts through the GIS sandbox', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-cartography-tool-'))
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'ledger.sqlite')
  t.after(() => {
    if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
  })
  mkdirSync(join(root, 'runs'))
  const registryRoot = join(root, 'registry')
  const importRoot = join(root, 'imports')
  const sourceDirectory = join(importRoot, 'marker-pack')
  mkdirSync(sourceDirectory, { recursive: true })
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5"/></svg>'
  writeFileSync(join(sourceDirectory, 'marker.svg'), svg)
  function unseal(path) {
    chmodSync(path, 0o700)
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.isDirectory()) unseal(join(path, item.name))
    }
  }
  const profile = join(root, 'cordis.yml')
  const qgisVersion = execFileSync('/usr/bin/python3', ['-I', '-B', '-c', 'from qgis.core import Qgis; print(Qgis.QGIS_VERSION)'],
    { cwd: root, encoding: 'utf8' }).trim()
  const runtime = { qgisPrefix: '/usr', qgisVersion, timeoutMs: 30000, memoryBytes: 3 * 2 ** 30, maxOutputBytes: 8 * 2 ** 20 }
  const services = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native']
  writeFileSync(profile, JSON.stringify([
    ...services.map(id => ({ id, name: '@deepseek-ai/dsh-' + id })),
    { id: 'policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: root, mode: 'workspace-write' } },
    { id: 'gis-asset-registry', name: '@deepseek-ai/dsh-gis-asset-registry', config: { root: registryRoot, importRoot } },
    { id: 'gis-map-styling', name: new URL('../src/index.ts', import.meta.url).href,
      config: { trustedRoots: [root], cartography: { ...runtime, registryRoot } } },
    { id: 'gis-map-layout', name: new URL('../../map-layout/src/index.ts', import.meta.url).href,
      config: { ...runtime, trustedRoots: [root], cartography: true, python: '/usr/bin/python3', maxFileBytes: 8 * 2 ** 20, maxZones: 32 } },
  ]))
  const ctx = await boot('gis-cartography-test', profile, undefined, undefined, new URL('.', import.meta.url).href)
    .catch(error => { rmSync(root, { recursive: true, force: true }); throw error })
  t.after(async () => {
    await ctx.fiber.dispose()
    unseal(root)
    rmSync(root, { recursive: true, force: true })
  })
  const session = ctx.sessions.create('cartography', { meta: { cwd: root } })
  const mapTools = () => ctx.tools.schemas().map(tool => tool.name).filter(name => name.startsWith('map.')).sort()
  assert.deepEqual(mapTools(),
    ['map.create_style', 'map.export_layout', 'map.layout.render', 'map.styling.export', 'map.styling.inspect'])
  let id = 0
  async function call(name, args, refusal) {
    const result = await ctx.tools.execute({
      agent: { id: session.id, session, ctx }, signal: AbortSignal.timeout(40000),
      calls: [{ type: 'tool-call', id: 'cartography-' + ++id, name, arguments: JSON.stringify(args) }],
    })
    const { isError, content, value } = result.results[0].result
    assert.equal(isError, Boolean(refusal), JSON.stringify(content))
    if (refusal) return assert.match(JSON.stringify(content), refusal)
    assert.equal(value.receiptVersion, 'gis.receipt.v2')
    assert.equal(value.output.sha256, digest(readFileSync(join(root, value.output.path))))
    return value
  }
  const registry = ctx.get('gisAssetRegistry').registry
  const pack = await registry.installPack({ packId: 'markers', version: '1', kind: 'symbol-pack',
    sourceDirectory, files: ['marker.svg'] })
  const active = await registry.activatePack(pack.packId, pack.version)
  const style = await call('map.styling.export', { layers: [
    { id: 'zone', kind: 'single', geometry: 'polygon', symbol: { color: '#bd2232' } },
    { id: 'poi', kind: 'single', geometry: 'point', symbol: { color: '#000000', svg: 'markers:marker' } },
    { id: 'image', kind: 'rgb', red: 3, green: 2, blue: 1 },
  ], output: 'runs/style', assetSnapshotDigest: active.assetSnapshotDigest })
  assert.equal(style.layerCount, 3)
  assert.equal(style.qmlFiles[0].sha256, digest(readFileSync(join(root, 'runs/style/zone.qml'))))
  assert.equal(style.assetSnapshotDigest, active.assetSnapshotDigest)
  assert.equal(readFileSync(join(root, 'runs/style/symbol-0.svg'), 'utf8'), svg)
  await registry.deactivatePack(pack.packId)
  const pinned = await call('map.styling.export', { layers: [
    { id: 'poi', kind: 'single', geometry: 'point', symbol: { color: '#000000', svg: 'markers:marker' } },
    { id: 'builtin', kind: 'single', geometry: 'point', symbol: { color: '#000000', svg: '@builtin:point' } },
  ], output: 'runs/pinned', assetSnapshotDigest: style.assetSnapshotDigest })
  assert.equal(pinned.assetSnapshotDigest, style.assetSnapshotDigest)
  assert.equal(readFileSync(join(root, 'runs/pinned/symbol-1.svg'), 'utf8'), svg)
  const inspection = await call('map.styling.inspect', { input: style.output.path })
  assert.equal(inspection.layerCount, 3)
  assert.equal(inspection.assetSnapshotDigest, style.assetSnapshotDigest)
  writeFileSync(join(root, 'unsafe.qml'), '<!DOCTYPE qgis><qgis/>')
  await call('map.styling.inspect', { input: 'unsafe.qml' }, /UNSAFE_XML/)
  await call('map.styling.export', { layers: [{ id: 'a', kind: 'rgb', red: 1, green: 2, blue: 3 }],
    output: 'runs/no-style', assetSnapshotDigest: 'b'.repeat(64) }, /ASSET_SNAPSHOT_DRIFT/)

  writeFileSync(join(root, 'zones.geojson'), JSON.stringify({
    type: 'FeatureCollection', crs: { type: 'name', properties: { name: 'EPSG:32631' } },
    features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon',
      coordinates: [[[400050, 4800050], [401900, 4800050], [401900, 4801500], [400050, 4800050]]] } }],
  }))
  execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
from osgeo import gdal, osr
gdal.UseExceptions()
dataset = gdal.GetDriverByName('GTiff').Create('image.tif', 20, 20, 3, gdal.GDT_Byte)
crs = osr.SpatialReference()
crs.ImportFromEPSG(32631)
dataset.SetSpatialRef(crs)
dataset.SetGeoTransform((400000, 100, 0, 4801600, 0, -80))
for i, value in enumerate((50, 100, 150), 1):
    dataset.GetRasterBand(i).Fill(value)
dataset = None
`], { cwd: root })
  const primary = { id: 'main', role: 'primary', x: 8, y: 20, width: 90, height: 75, layers: ['zones', 'image'],
    crs: 'EPSG:32631', extent: [400000, 4800000, 402000, 4801600] }
  const spec = { page: { width: 180, height: 110, dpi: 96 },
    title: { x: 8, y: 5, width: 120, height: 12, text: 'Sample survey', fontSize: 14 },
    frames: [primary, { ...primary, id: 'inset', role: 'inset', x: 106, width: 65, height: 55 }],
  }
  const layers = [
    { id: 'zones', title: 'Zones', source: 'zones.geojson', style: style.qmlFiles[0].path },
    { id: 'image', title: 'RGB', source: 'image.tif', style: style.qmlFiles[2].path },
  ]
  const layout = await call('map.layout.render', { spec, layers, output: 'runs/layout' })
  assert.equal(layout.frameCount, 2)
  const qpt = readFileSync(join(root, layout.template.path))
  assert.equal(layout.template.sha256, digest(qpt))
  assert.equal(layout.verifiedFacts.find(fact => fact.name === 'frameCount').readbackHash, layout.template.sha256)
  const replay = await call('map.layout.render', { template: layout.template.path, layers, output: 'runs/replay' })
  assert.equal(replay.output.sha256, layout.output.sha256)
  assert.deepEqual(readdirSync(join(root, 'runs')).sort(), ['layout', 'pinned', 'replay', 'style'])
  await [...ctx.loader.entries()].find(entry => entry.options.id === 'gis-map-layout').fiber.dispose()
  await ctx.loader.await()
  assert.deepEqual(mapTools(), ['map.create_style', 'map.styling.export', 'map.styling.inspect'])
})
