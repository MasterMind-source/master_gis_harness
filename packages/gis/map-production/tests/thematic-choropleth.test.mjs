/** Exercise the offline GeoJSON and CSV choropleth through the native tools and Session delivery. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifiedCartographyLayout } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import Sessions from '@deepseek-ai/dsh-session'
import Tools from '@deepseek-ai/dsh-tools'
import { WorkspaceFiles } from '../../../api/workspace-files/src/index.ts'
import { boot } from '../../../boot/app-boot/src/index.ts'
import SystemPrompt from '../../../core/system-prompt/src/index.ts'
import * as Native from '../../../core/tool-executor-native/src/index.ts'
import { LocalFileSystem } from '../../../fs/fs-local/src/index.ts'
import * as Persistence from '../../../session/session-persistence-jsonl/src/index.ts'

const python = '/usr/bin/python3'
const input = 'world_countries.geojson'
const layerName = 'ne_110m_admin_0_countries'
const table = 'indicators.csv'
const cleaned = 'countries.gpkg'
const growthHeader = 'GDP per capita growth (annual %) - World Bank Development Indicators, historical'.slice(0, 72)
const populationHeader = 'Population growth (annual %) - World Bank Development Indicators, historical estimates'.slice(0, 80)
const columnAliases = { [growthHeader]: 'gdp_growth', [populationHeader]: 'pop_growth' }
const keepFields = ['ISO_A3', 'NAME']
const nullTokens = ['..', '', 'N/A']
const missingGrowth = new Map([[3, '..'], [34, ''], [65, 'N/A'], [96, '..'], [127, 'N/A']])
const sentinel = new Set([22, 87, 151])
const countryCode = i => String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26, 88)

const colors = ['#023858', '#045a8d', '#0570b0', '#3a8b36', '#a03e21', '#85346c', '#675c24']
const noDataColor = '#ceaa85'
const noDataLabel = '无数据'
const breaks = [0, 23, 46, 69, 92, 115, 138, 158]
const page = { width: 260, height: 146, dpi: 180 }
const extent = [-17_500_000, -8_600_000, 17_500_000, 8_600_000]
const frame = { id: 'main', role: 'primary', x: 8, y: 29, width: 180, height: 88, layers: ['world'], crs: 'EPSG:8857', extent }
const legend = { x: 193, y: 29, width: 66, height: 59, title: '实际GDP年增长率（%）' }
const scaleBar = { x: 8, y: 120, width: 100, height: 20 }

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const runPython = (cwd, code, ...args) => execFileSync(python, ['-I', '-B', '-c', code, ...args], {
  cwd, timeout: 20_000,
})
const rectangle = (x, y, w, h) => [[[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]]]

function writeInputs(root) {
  assert.deepEqual([growthHeader.length, populationHeader.length], [72, 80])
  const nameFields = Array.from({ length: 159 }, (_, i) => 'NAME_ALT_' + i)
  const rows = [`Code,Entity,"${growthHeader}","${populationHeader}"`]
  const expected = {}
  let growth = 0
  const features = Array.from({ length: 177 }, (_, i) => {
    const code = sentinel.has(i) ? '-99' : countryCode(i)
    const country = 'Country ' + (i + 1)
    const matched = code !== '-99' && i < 167
    const value = matched && !missingGrowth.has(i) ? growth++ : null
    if (matched) rows.push(`${code},${country},${value ?? missingGrowth.get(i)},${i / 4}`)
    expected[country] = [code, value, matched ? i / 4 : null]
    const properties = {
      ISO_A3: code, NAME: country, ADMIN: country, SOVEREIGNT: country, ADM0_A3: countryCode(i),
      CONTINENT: 'Continent ' + (i % 7), REGION_UN: 'Region ' + (i % 6),
      POP_EST: 100_000 + 1000 * i, GDP_MD: 123 + i / 4,
      ...Object.fromEntries(nameFields.map((field, j) => [field, country + ' (' + j + ')'])),
    }
    const x = -169 + (i % 18) * 19
    const y = -70 + Math.floor(i / 18) * 15
    const geometry = i < 148
      ? { type: 'Polygon', coordinates: rectangle(x, y, 14, 11) }
      : { type: 'MultiPolygon', coordinates: [rectangle(x, y, 9, 11), rectangle(x + 10, y + 2, 4, 7)] }
    return { type: 'Feature', properties, geometry }
  })
  for (let i = 0; i < 30; i++) rows.push(`REG${i},Region ${i},900,900`)
  assert.equal(rows.length - 1, 194)
  writeFileSync(join(root, input), JSON.stringify({ type: 'FeatureCollection', name: layerName, features }))
  writeFileSync(join(root, table), rows.join('\n') + '\n')
  writeFileSync(join(root, 'duplicate.csv'), [...rows, ` ${countryCode(0).toLowerCase()} ,Duplicate Country 1,42,2`, ''].join('\n'))
  return expected
}

async function bootTools(base, root) {
  const [gdalVersion, qgisVersion] = runPython(root, `
from osgeo import gdal
from qgis.core import Qgis
print(gdal.VersionInfo('RELEASE_NAME'))
print(Qgis.QGIS_VERSION)
`).toString().trim().split('\n')
  const limits = { python, maxFileBytes: 4 * 2 ** 20, maxOutputBytes: 4 * 2 ** 20, timeoutMs: 30_000 }
  const memoryBytes = 2 ** 30
  const entries = [
    ['schema-clean', { ...limits, workspaceRoot: root, maxFeatures: 200, maxFields: 64 }],
    ['map-production', { ...limits, cartography: true, trustedRoots: [root], qgisPrefix: '/usr', qgisVersion, maxZones: 1, memoryBytes }],
    ['delivery-export', { python, workspaceRoot: root, maxSourceBytes: limits.maxFileBytes, timeoutMs: limits.timeoutMs }],
    ['ext-gdal-ogr', { ...limits, workspaceRoot: root, gdalVersion, maxFeatures: 200, maxCells: 10_000, memoryBytes }],
  ]
  const profile = join(base, 'cordis.yml')
  writeFileSync(profile, JSON.stringify(entries.map(([id, config]) => ({
    id, name: new URL(`../../${id}/src/index.ts`, import.meta.url).href, config, required: true,
  }))))
  return boot('thematic-choropleth-test', profile, undefined, async ctx => {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(Native)
    await ctx.plugin(Sessions)
    await ctx.plugin(Persistence, { root: join(base, 'sessions'), compression: 'none' })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    ctx.provide('sandboxPolicy', { resolve: ({ session }) => ({
      mode: 'workspace-write', workspaceRoot: root, sessionId: session.id,
    }) })
    new WorkspaceFiles(ctx, { maxBytes: 65536, maxFileBytes: limits.maxFileBytes, maxLines: 100, maxEntries: 100 })
  }, import.meta.url)
}

function verifyGeoPackage(root, expected) {
  runPython(root, `
import json, sys
from collections import Counter
from osgeo import ogr
ogr.UseExceptions()

input_file, output_file, layer_name, expected_json = sys.argv[1:]
expected = json.loads(expected_json)
with ogr.Open(input_file) as source, ogr.Open(output_file) as output:
    before, after = source.GetLayer(0), output.GetLayerByName('cleaned')
    assert before.GetName() == layer_name
    assert before.GetLayerDefn().GetFieldCount() == 168
    assert after.GetLayerDefn().GetFieldCount() == 4
    assert before.GetFeatureCount() == after.GetFeatureCount() == 177
    assert after.GetSpatialRef().GetAuthorityCode(None) == '4326'
    assert after.GetGeomType() == ogr.wkbMultiPolygon
    originals = {feature['NAME']: feature for feature in before}
    assert Counter(f.geometry().GetGeometryType() for f in originals.values()) == {
        ogr.wkbPolygon: 148, ogr.wkbMultiPolygon: 29,
    }
    for feature in after:
        country = feature['country']
        assert [feature['code'], feature['growth'], feature['population']] == expected.pop(country)
        geometry = ogr.ForceToMultiPolygon(originals[country].geometry().Clone())
        assert feature.geometry().Equals(geometry), country
    assert not expected
`, input, cleaned, layerName, JSON.stringify(expected))
}

function verifyLayoutPixels(root, path, palette = colors) {
  runPython(root, `
import json, sys
from collections import Counter
from itertools import groupby
from math import ceil
from PIL import Image, ImageColor

path, spec = sys.argv[1:]
page, frame, legend, scale, colors = json.loads(spec)
with Image.open(path) as png:
    image = png.convert('RGB')

def crop(box):
    x, y, w, h = (box[key] for key in ('x', 'y', 'width', 'height'))
    px = lambda mm: round(mm * image.width / page['width'])
    py = lambda mm: round(mm * image.height / page['height'])
    return image.crop((px(x), py(y), px(x + w), py(y + h)))

def dark(pixel):
    return max(pixel) < 90

body = Counter(crop(frame).getdata())
key = crop(legend)
swatch_rows = []
for color in colors:
    rgb = ImageColor.getrgb(color)
    assert body[rgb] >= 80, f'map body has only {body[rgb]} pixels of {color}'
    pixels = [(x, y) for y in range(key.height) for x in range(key.width)
              if key.getpixel((x, y)) == rgb]
    assert len(pixels) >= 10, f'legend swatch missing for {color}'
    right = max(x for x, y in pixels)
    top, bottom = min(y for x, y in pixels), max(y for x, y in pixels)
    swatch_rows.append(top)
    label = key.crop((right + 2, max(0, top - 3), key.width, min(key.height, bottom + 4)))
    assert sum(map(dark, label.getdata())) >= 6, f'legend text missing beside {color}'
assert swatch_rows == sorted(set(swatch_rows)), swatch_rows

def ink_row(y):
    return any(min(key.getpixel((x, y))) < 245 for x in range(key.width))

# Occupied rows span the full legend width, including glyphs beyond the first swatch and label.
bands = [list(rows) for ink, rows in groupby(range(key.height), key=ink_row) if ink]
assert len(bands) >= 3, 'expected legend title, layer title and first class'
heading, layer_title, first_class = bands[:3]
assert swatch_rows[0] in first_class, f'first swatch shares a title row or band: {swatch_rows[0]}'
gap = ceil(page['dpi'] / 25.4)
assert layer_title[0] - heading[-1] - 1 >= gap, 'legend title overlaps the layer title'
assert first_class[0] - layer_title[-1] - 1 >= gap, 'layer title overlaps the first class'

bar = crop(scale)
ink_per_row = [sum(dark(bar.getpixel((x, y))) for x in range(bar.width)) for y in range(bar.height)]
baseline = max(range(bar.height), key=ink_per_row.__getitem__)
assert ink_per_row[baseline] >= 30, 'scale bar has no visible segment'
assert sum(ink_per_row[:max(0, baseline - 5)]) >= 20, 'scale bar has no visible labels'
`, path, JSON.stringify([page, frame, legend, scaleBar, [...palette, noDataColor]]))
}

test('177 country choropleth renders and delivers exactly the selected layout from its Session', {
  skip: process.platform !== 'linux',
}, async t => {
  const base = mkdtempSync('/var/tmp/gis-thematic-choropleth-')
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(base, 'broker.sqlite')
  let ctx, writer
  t.after(async () => {
    try {
      await writer?.close()
    } finally {
      try {
        await ctx?.fiber.dispose()
      } finally {
        if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
        else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
        rmSync(base, { recursive: true, force: true })
      }
    }
  })

  const root = join(base, 'workspace')
  mkdirSync(root)
  const expected = writeInputs(root)
  ctx = await bootTools(base, root)
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
  const agent = { id: session.id, session }
  writer = await ctx.sessionPersistence.create(session.header)
  const invoke = async (name, id, args) => {
    const calls = [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }]
    const { results } = await ctx.tools.execute({ agent, calls, signal: AbortSignal.timeout(60_000) })
    return results[0].result
  }
  const success = async (name, id, args) => {
    const result = await invoke(name, id, args)
    assert.equal(result.isError, false, JSON.stringify(result.error ?? result.content))
    return result
  }

  const inspection = (await success('dataset.schema_validate', 'inspect', {
    input, keepFields, table, columnAliases, schema: { crs: 'EPSG:4326', geometryType: 'MultiPolygon' },
  })).value
  assert.equal(inspection.validationStatus, 'passed')
  assert.equal(inspection.source.layer, layerName)
  assert.equal(inspection.schemaReport.checkedFeatures, 177)
  assert.equal(inspection.schemaReport.geometryType, 'MultiPolygon')
  assert.deepEqual(inspection.schemaReport.fields.map(field => field.name), keepFields)
  assert.deepEqual(inspection.csvReport, { rows: 194, blankCounts: { Code: 0, Entity: 0, gdp_growth: 1, pop_growth: 0 } })

  const cleanArgs = {
    input, keepFields, columnAliases, output: cleaned, onInvalid: 'fail', joinMode: 'left',
    join: { input: table, leftKey: 'ISO_A3', rightKey: 'Code', normalize: 'trim_upper' },
    fieldMap: [
      { source: 'ISO_A3', target: 'code', type: 'string', nullable: false },
      { source: 'NAME', target: 'country', type: 'string', nullable: false },
      { source: 'csv.gdp_growth', target: 'growth', type: 'real', nullable: true },
      { source: 'csv.pop_growth', target: 'population', type: 'real', nullable: true },
    ],
    valueRules: [{ field: 'growth', operation: 'map_null', nullTokens }],
  }
  const duplicate = await invoke('dataset.attributes.clean', 'duplicate', {
    ...cleanArgs, join: { ...cleanArgs.join, input: 'duplicate.csv' },
  })
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.error.message, /SCHEMA_MISMATCH.*reason=DUPLICATE/u)
  assert.equal(existsSync(join(root, cleaned)), false)

  const cleaning = (await success('dataset.attributes.clean', 'clean', cleanArgs)).value
  assert.deepEqual(cleaning.input, inspection.source)
  assert.deepEqual(cleaning.table, inspection.table)
  assert.equal(cleaning.output.featureCount, 177)
  assert.equal(cleaning.qc.matchRateMatches, true)
  assert.equal(cleaning.qc.geometryPreserved, true)
  assert.deepEqual(cleaning.matchRate, {
    totalFeatures: 177, matchedFeatures: 164, validObservations: 159, unmatchedFeatures: 13,
    matchedNullFeatures: 5, noDataFeatures: 18, extraTableRows: 30,
  })
  verifyGeoPackage(root, expected)

  const name = 'map.produce_cartography'
  const callId = 'produce'
  const args = {
    output: 'runs/choropleth',
    layers: [{ id: 'world', title: '2024年实际GDP增长率（%）', source: cleaned, layerName: cleaning.output.layer }],
    styles: [{
      id: 'world', kind: 'graduated', geometry: 'polygon', field: 'growth', method: 'manual', k: colors.length,
      breaks, symbols: colors.map(color => ({ color })), noDataLabel, noDataColor,
    }],
    layout: {
      page, frames: [frame], legend, scaleBar,
      title: { x: 8, y: 6, width: 180, height: 16, text: 'World economic growth', fontSize: 16 },
    },
  }
  const production = await success(name, callId, args)
  const path = args.output + '/layout.png'
  const productionPath = args.output + '/production.json'
  const productionBytes = readFileSync(join(root, productionPath))
  const manifest = JSON.parse(productionBytes)
  const receipt = JSON.parse(readFileSync(join(root, args.output, 'receipt.json'), 'utf8'))
  assert.deepEqual(receipt, production.value)
  assert.deepEqual(receipt.manifest, manifest)
  assert.deepEqual(receipt.output, {
    path: productionPath, sha256: sha256(productionBytes), sizeBytes: productionBytes.length, mediaType: 'application/json',
  })
  assert.deepEqual(manifest.classifications, [{
    layerId: 'world', field: 'growth', method: 'manual', breaks, classCounts: [23, 23, 23, 23, 23, 23, 21],
    validCount: 159, nullCount: 18, nodataCount: 0,
  }])
  const { selectedArtifact, selectedRound, rounds } = manifest.visualQa
  const { metrics } = rounds[selectedRound - 1]
  for (const component of [metrics.legend, metrics.scaleBar]) {
    assert.deepEqual(component, { required: true, present: true, valid: true, clipped: false })
  }
  assert.equal(metrics.mapExtentClipped, false)
  const qpt = readFileSync(join(root, args.output, 'layout.qpt'))
  assert.equal(manifest.files.find(file => file.file === 'layout.qpt').sha256, sha256(qpt))
  assert.match(qpt.toString(), /<authid>EPSG:8857<\/authid>/u)
  assert.match(qpt.toString(), /id="dsh-legend"/u)
  assert.match(qpt.toString(), /id="dsh-scaleBar"/u)
  assert.match(qpt.toString(), /unitLabel="km"/u)
  assert.ok(readFileSync(join(root, args.output, 'world.qml'), 'utf8').includes(`label="${noDataLabel}"`))
  verifyLayoutPixels(root, path)

  const png = readFileSync(join(root, path))
  const pngHash = sha256(png)
  assert.equal(selectedArtifact.file, 'layout.png')
  assert.equal(selectedArtifact.sha256, pngHash)
  const claim = { sessionId: session.id, callId, mode: 'single-v1', path }
  assert.deepEqual(verifiedCartographyLayout(receipt, claim, productionBytes), {
    path, sha256: pngHash, sizeBytes: png.length, mediaType: 'image/png',
  })
  assert.equal(verifiedCartographyLayout(receipt, { ...claim, callId: 'other-call' }, productionBytes), undefined)
  assert.equal(verifiedCartographyLayout(receipt, { ...claim, sessionId: 'other-session' }, productionBytes), undefined)

  const step = { turn: 1, step: 1 }
  const json = JSON.stringify(args)
  const toolCall = { type: 'tool-call', id: callId, name, arguments: json }
  session.append('turn/start', { turn: step.turn })
  session.append('step/start', step)
  session.append('assistant/message', {
    ...step,
    message: createAssistantMessage({ content: [toolCall], source: { provider: 'local', model: 'local' } }),
    stream: [
      { type: 'tool-call-chunks', time0: 0, index: 0, id: callId, name, dt: [], args: [json] },
      { type: 'chunk', time: 0, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
    ],
  }, { surfaceOp: 'append' })
  session.append('tool/call', { ...step, callId, name, arguments: json })
  session.append('tool/result', {
    ...step, message: createToolResultMessage({ callId, content: production.content, isError: false }),
  }, { surfaceOp: 'append' })
  assert.equal(await ctx.sessions.flush(session), true)
  await writer.flush()

  const output = 'choropleth.zip'
  const exported = (await success('gis.delivery.export', 'export', { path, callId, mode: claim.mode, output })).value
  assert.equal(exported.version, claim.mode)
  const [member] = exported.members
  assert.equal(member.packagePath, 'map/map.png')
  assert.equal(member.sha256, pngHash)
  assert.equal(member.source.sessionId, session.id)
  assert.equal(member.source.callId, callId)
  const archivedPng = runPython(root, `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.namelist() == ['map/map.png', 'manifest.json']
    assert json.loads(archive.read('manifest.json'))['entries'] == [json.loads(sys.argv[2])]
    sys.stdout.buffer.write(archive.read('map/map.png'))
`, output, JSON.stringify(member))
  assert.equal(sha256(archivedPng), pngHash)

  const latinColors = [...colors, '#493789']
  const latin = await success(name, 'produce-latin', {
    ...args,
    output: 'runs/choropleth-latin',
    layers: [{ ...args.layers[0], title: 'Annual GDP growth by country' }],
    styles: [{ ...args.styles[0], k: latinColors.length, breaks: [0, 20, 40, 60, 80, 100, 120, 140, 158],
      symbols: latinColors.map(color => ({ color })) }],
    layout: { ...args.layout, legend: { ...legend, title: 'GDP growth' } },
  })
  assert.deepEqual(latin.value.manifest.visualQa.rounds[0].metrics.legend,
    { required: true, present: true, valid: true, clipped: false })
  verifyLayoutPixels(root, 'runs/choropleth-latin/layout.png', latinColors)

  const ogr = 'gis_ext_gdal_ogr.run'
  const hint = await invoke(ogr, 'geojson-hint', {
    algorithm_id: 'ogr.translate.vector', recipe: 'ogr.translate.vector', input,
    layer: layerName, output: 'translated.gpkg',
  })
  assert.equal(hint.isError, true)
  assert.match(hint.error.message, /PATH_DENIED.*GeoJSON.*attribute CSV.*schema-clean.*dataset\.schema_validate.*dataset\.attributes\.clean/u)
  assert.doesNotMatch(hint.error.message, /io[-_]convert/u)
  const csvHint = await invoke(ogr, 'csv-hint', {
    algorithm_id: 'ogr.translate.vector', input: table, layer: layerName, output: 'translated.gpkg',
  })
  assert.equal(csvHint.isError, true)
  assert.match(csvHint.error.message, /PATH_DENIED.*attribute CSV.*GeoJSON.*schema-clean.*dataset\.schema_validate.*dataset\.attributes\.clean/u)
  assert.match(csvHint.error.message, /CSV with confirmed EPSG:4326 coordinates check gis_io_convert\.batch/u)
  const { description } = ctx.tools.schemas().find(tool => tool.name === ogr)
  assert.match(description, /GeoJSON.*CSV.*schema-clean.*dataset\.schema_validate.*dataset\.attributes\.clean/u)
  assert.doesNotMatch(description, /io[-_]convert/u)
})
