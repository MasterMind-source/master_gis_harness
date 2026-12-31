/** Targeted source tests for the classification and registered cartography tools. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { classifyNumericSeries } from '@deepseek-ai/dsh-gis-map-statistics'
import { compileStyle } from '../src/style-spec.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const manualLayer = { id: 'growth', kind: 'graduated', geometry: 'polygon', field: 'growth_rate',
  method: 'manual', k: 2, breaks: [-60, 10, 20], symbols: [{ color: '#183550' }, { color: '#5a912c' }],
  noDataLabel: '无数据', noDataColor: '#d9d9d9' }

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

test('manual styles compile from breaks, validate their palette and normalize optional no-data styling', () => {
  const compiled = compileStyle([{ ...manualLayer, values: [null, 0, 10, 20] }]).layers[0]
  assert.deepEqual(compiled.classes.map(({ label, count }) => [label, count]), [['[-60, 10)', 1], ['[10, 20]', 2]])
  assert.equal(compiled.noDataLabel, '无数据')
  assert.equal(compiled.noDataColor, '#d9d9d9')
  assert.equal(compileStyle([{ ...manualLayer, noDataLabel: undefined }]).layers[0].noDataLabel, 'No data')
  assert.equal(compileStyle([{ ...manualLayer, noDataColor: undefined }]).layers[0].noDataColor, '#d9d9d9')
  assert.throws(() => compileStyle([{ ...manualLayer, symbols: manualLayer.symbols.slice(1) }]), /one symbol per requested class/)
  assert.throws(() => compileStyle([{ ...manualLayer, breaks: [0, 0, 20] }]), /finite and strictly increasing/)
  assert.throws(() => compileStyle([{ ...manualLayer, noDataColor: 'gray' }]), /#RRGGBB noDataColor/)
  assert.throws(() => compileStyle([{ ...manualLayer, noDataLabel: ' ' }]), /printable noDataLabel/)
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
  const { breaks: _breaks, ...fieldOnly } = manualLayer
  for (const method of ['quantile', 'equal', 'manual']) {
    await call('map.styling.export', { layers: [{ ...fieldOnly, method }], output: 'runs/field-only' }, /oneOf branch \(matched 0\)/)
  }
  const style = await call('map.styling.export', { layers: [
    { id: 'zone', kind: 'single', geometry: 'polygon', symbol: { color: '#bd2232' } },
    { id: 'poi', kind: 'single', geometry: 'point', symbol: { color: '#000000', svg: 'markers:marker' } },
    { id: 'image', kind: 'rgb', red: 3, green: 2, blue: 1 },
    manualLayer,
  ], output: 'runs/style', assetSnapshotDigest: active.assetSnapshotDigest })
  assert.equal(style.layerCount, 4)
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
  assert.equal(inspection.layerCount, 4)
  assert.equal(inspection.assetSnapshotDigest, style.assetSnapshotDigest)
  writeFileSync(join(root, 'unsafe.qml'), '<!DOCTYPE qgis><qgis/>')
  await call('map.styling.inspect', { input: 'unsafe.qml' }, /INVALID_STYLE.*phase=input reason=INVALID/)
  await call('map.styling.export', { layers: [{ id: 'a', kind: 'rgb', red: 1, green: 2, blue: 3 }],
    output: 'runs/no-style', assetSnapshotDigest: 'b'.repeat(64) }, /ASSET_SNAPSHOT_DRIFT/)

  execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
from pathlib import Path
import sys
from xml.etree import ElementTree as ET

sys.path[:0] = sys.argv[1:]
from print_worker import qml_document
from safe_xml import Refusal

exported = Path('runs/style/growth.qml')
doc, qml, raster = qml_document(exported)
assert doc.documentElement().tagName() == 'qgis' and raster is None
assert qml.attrib['type'] == 'RuleRenderer'
rules = qml.findall('rules/rule')
assert [(r.attrib['label'], r.attrib['filter']) for r in rules] == [
    ('[-60, 10)', '"growth_rate" IS NOT NULL AND "growth_rate" >= -60 AND "growth_rate" < 10'),
    ('[10, 20]', '"growth_rate" IS NOT NULL AND "growth_rate" >= 10 AND "growth_rate" <= 20'),
    ('无数据', '"growth_rate" IS NULL'),
]
symbol = qml.find(f"symbols/symbol[@name='{rules[-1].attrib['symbol']}']")
assert symbol.find("layer/Option/Option[@name='color']").attrib['value'].split(',')[:4] == ['217', '217', '217', '255']

tree = ET.parse(exported)
filter_rule = tree.find('renderer-v2/rules/rule')
mutated = Path('modified.qml')
filter_rule.set('filter', '''"growth_rate" >= 0 AND "zone" = 'Survey A' ''')
tree.write(mutated, encoding='utf-8')
qml_document(mutated)
for condition in [
    'growth_rate IS NULL',
    'NULLANDTRUE = 1',
    '"growth_rate" IS NOT 0',
    '"growth_rate" IS TRUE',
    'lower("growth_rate") IS NULL',
    '"growth_rate" IS NULL OR "growth_rate" < 5',
    '"growth_rate" IS NULL AND "growth_rate" < (SELECT 1)',
    '"growth_rate" IS NULL AND "growth_rate" < -(2 + 3)',
    '"growth_rate" IS NULL AND "growth_rate" < 1e999',
    '"growth_rate" IS NULL -- "growth_rate" = 1',
    '"growth_rate" IS NULL; "growth_rate" = 1',
]:
    filter_rule.set('filter', condition)
    tree.write(mutated, encoding='utf-8')
    try:
        qml_document(mutated)
    except Refusal as error:
        assert error.code == 'INVALID_STYLE', (condition, error)
    else:
        raise AssertionError(f'Accepted unsafe QML rule: {condition}')

ns = {'': 'http://www.opengis.net/sld', 'ogc': 'http://www.opengis.net/ogc'}
sld = ET.parse('runs/style/style.sld')
rules = sld.findall("NamedLayer[Name='growth']/UserStyle/FeatureTypeStyle/Rule", ns)
assert [r.findtext('Title', namespaces=ns) for r in rules] == ['[-60, 10)', '[10, 20]', '无数据']
for rule in rules[:2]:
    assert rule.findtext('ogc:Filter/ogc:And/ogc:Not/ogc:PropertyIsNull/ogc:PropertyName', namespaces=ns) == 'growth_rate'
test = rules[-1].find('ogc:Filter/ogc:PropertyIsNull', ns)
assert len(test) == 1 and test.findtext('ogc:PropertyName', namespaces=ns) == 'growth_rate'
assert rules[-1].findtext("PolygonSymbolizer/Fill/CssParameter[@name='fill']", namespaces=ns) == '#d9d9d9'
`, fileURLToPath(new URL('../../map-layout/src', import.meta.url)), fileURLToPath(new URL('../src', import.meta.url))], { cwd: root })

  writeFileSync(join(root, 'zones.geojson'), JSON.stringify({
    type: 'FeatureCollection', crs: { type: 'name', properties: { name: 'EPSG:32631' } },
    features: [{ type: 'Feature', properties: { growth_rate: -5 }, geometry: { type: 'Polygon',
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
    { id: 'zones', title: 'Zones', source: 'zones.geojson', style: style.qmlFiles[3].path },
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
