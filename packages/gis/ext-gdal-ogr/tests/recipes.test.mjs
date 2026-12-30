import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { AssetRegistry } from '../../asset-registry/src/index.ts'
import { builtinAssetSnapshotDigest, resolveRecipe } from '../src/recipes.ts'

const engine = "gdal-ogr"
const legacy = "gdal.warp.raster"
const defaults = {"targetCrs": "EPSG:3857"}
const recipe = "gdal.dem.hillshade"
const parameter = "azimuth"
const value = 270
const rejected = 720
const worker = fileURLToPath(new URL('../src/recipe_worker.py', import.meta.url))
const fixtureRoot = fileURLToPath(new URL('./', import.meta.url))
const backend = fileURLToPath(new URL('../src/backend.py', import.meta.url))

function diagnostic(code, message, ...privatePaths) {
  return (error) => {
    assert.equal(error.code, code)
    assert.equal(error.message, `${code}: ${message}`)
    for (const path of privatePaths) assert.ok(!error.message.includes(path))
    assert.doesNotMatch(error.message, /(?:\/home\/|\/(?:var\/)?tmp\/|\/output\/|[A-Za-z]:\\)/u)
    return true
  }
}

function runnerConfig(root) {
  return {
    python: '/usr/bin/python3', workspaceRoot: root, gdalVersion: '3.11.5',
    maxFileBytes: 1_048_576, maxOutputBytes: 1_048_576, maxCells: 10_000,
    maxFeatures: 1_000, memoryBytes: 1_073_741_824, timeoutMs: 20_000,
  }
}

function workerCheck(job, staged) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('recipes', sys.argv[1])
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
job, legacy, defaults = json.load(sys.stdin)
try:
    algorithm, operation, params = worker.select(job, legacy, defaults, Path(sys.argv[2]))
    command = worker.arguments(operation, params) if 'argv' in operation else [operation['action']]
    print(json.dumps(dict(algorithm=algorithm, params=params, command=command)))
except worker.RecipeRefusal as error:
    print(json.dumps(dict(code=str(error))))
`, worker, staged], { input: JSON.stringify([job, legacy, defaults]), encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout)
}

async function fixture(t) {
  const root = await mkdtemp(join(fixtureRoot, '.recipe-test-'))
  t.after(async () => {
    async function unseal(path) {
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await unseal(join(path, entry.name))
      }
    }
    await unseal(root)
    await rm(root, { recursive: true, force: true })
  })
  const staged = join(root, 'staged')
  const source = join(root, 'source')
  await Promise.all([mkdir(staged), mkdir(source)])
  return { root, staged, source }
}

void test('legacy arguments and bounded builtin recipes resolve identically on both sides', async (t) => {
  const { staged } = await fixture(t)
  const before = await resolveRecipe({}, legacy, undefined, defaults)
  const selected = await resolveRecipe({ recipe, params: { [parameter]: value } }, legacy, undefined, defaults)
  await writeFile(join(staged, 'recipes.json'), before.definitions)
  assert.equal(before.job.assetSnapshotDigest, builtinAssetSnapshotDigest)
  assert.equal(before.job.algorithm, legacy)
  assert.deepEqual(workerCheck(before.job, staged).params, before.job.values)
  const parsed = workerCheck(selected.job, staged)
  assert.equal(parsed.algorithm, recipe)
  assert.deepEqual(parsed.params, selected.job.values)
  assert.deepEqual(parsed.command, ['dem'])
  assert.deepEqual(workerCheck({ ...selected.job, algorithm: 'undeclared' }, staged), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ ...selected.job, selection: { ...selected.job.selection, params: { [parameter]: rejected } } }, staged),
    { code: 'INVALID_PARAMETERS' })
  assert.deepEqual(workerCheck({ ...selected.job, builtinDigest: 'b'.repeat(64) }, staged), { code: 'ASSET_SNAPSHOT_DRIFT' })
})

void test('unsafe recipe selectors, flags, expressions and traversal fail closed', async () => {
  for (const selection of [
    { recipe: '../run' }, { recipe: 'constructor' }, { recipe: 'sh -c' }, { recipe, params: { command: 'sh' } },
    { recipe, params: { [parameter]: rejected } }, { recipe, params: { [parameter]: '1; /tmp/run' } },
    { recipe, params: { output: '../outside.tif' } }, { recipe, params: { '--help': true } },
  ]) {
    await assert.rejects(resolveRecipe(selection, legacy, undefined, defaults),
      { code: /^(CAPABILITY_NOT_APPROVED|INVALID_PARAMETERS)$/u })
  }
  await assert.rejects(resolveRecipe({ recipe, assetSnapshotDigest: 'a'.repeat(64) }, legacy, undefined, defaults),
    { code: 'ASSET_SNAPSHOT_DRIFT' })
})

void test('tool diagnostics identify the invalid field and omit host and worker paths', async (t) => {
  const { GdalOgrRunner } = await import('../src/runner.ts')
  const root = fixtureRoot.slice(0, -1)
  const config = runnerConfig(root)
  const runner = new GdalOgrRunner({}, config, backend)
  t.after(() => runner.dispose())
  const signal = new AbortController().signal
  const identity = { sessionId: 'diagnostic-session', callId: 'diagnostic-call' }
  const slope = { algorithm_id: 'gdal.dem.slope', input: 'data/input.tif', output: 'out/result.tif' }
  const translate = { algorithm_id: 'ogr.translate.vector', input: 'data/input.gpkg', output: 'out/result.gpkg', params: {} }
  for (const recipe of [undefined, 'ogr.translate.vector']) {
    await assert.rejects(runner.execute({ ...translate, input: 'data/field-survey-utf8.csv', recipe }, root, signal, identity),
      /PATH_DENIED.*UTF-8 CSV.*EPSG:4326.*gis_io_convert.batch.*composite.options.*prepared spatial GeoPackage/u)
  }
  const cutline = { ...slope, algorithm_id: 'gdal.cutline.raster', cutline: 'data/mask.gpkg' }
  const privatePath = join(root, 'private.gpkg')
  for (const [args, code, message] of [
    [{ ...translate, input: privatePath }, 'PATH_DENIED', 'Path: use a portable workspace-relative input such as `data/input.gpkg`.'],
    [{ ...slope, output: 'C:\\temp\\private.tif' }, 'PATH_DENIED', 'Path: use a portable workspace-relative output such as `out/result.tif`.'],
    [{ ...slope, input: 'data/input.gpkg' }, 'PATH_DENIED', 'Format: use GTiff for input with a matching extension, such as `data/input.tif`.'],
    [{ ...slope, output: 'out/result.gpkg' }, 'PATH_DENIED', 'Format: use GTiff for output with a matching extension, such as `out/result.tif`.'],
    [{ ...slope, format: 'GPKG' }, 'INVALID_ARGUMENT', 'Format: set format to GTiff or omit it.'],
    [{ ...translate, layer: privatePath }, 'INVALID_ARGUMENT', 'Layer: set layer to an existing GeoPackage layer name such as roads. Use a letter first, then letters, digits or underscores (up to 63 characters).'],
    [{ ...slope, layer: 'roads' }, 'INVALID_ARGUMENT', 'Layer: omit layer for raster input.'],
    [cutline, 'INVALID_ARGUMENT', 'Layer: set cutlineLayer to an existing GeoPackage layer name such as mask. Use a letter first, then letters, digits or underscores (up to 63 characters).'],
    [{ ...cutline, cutline: 'data/mask.tif' }, 'PATH_DENIED', 'Format: use GPKG for cutline with a matching extension, such as `data/mask.gpkg`.'],
    [{ ...slope, params: { scale: '/var/tmp/private' } }, 'INVALID_PARAMETERS', 'Parameter scale: supply a number from 0.001 to 1000000 in params.'],
    [{ ...slope, params: { [privatePath]: true } }, 'INVALID_PARAMETERS', 'Parameters: remove undeclared keys from params for the selected recipe.'],
    [{ ...slope, algorithm_id: 'gdal.clip.raster', params: { west: 12, south: 0, east: 11, north: 1 } },
      'INVALID_PARAMETERS', 'Parameters: set west below east and south below north in params.'],
  ]) {
    await assert.rejects(runner.execute(args, root, signal, identity), diagnostic(code, message, root, privatePath))
  }

  for (const operation of [translate, slope]) {
    const input = 'downloads/public/private-parcels.geojson'
    await assert.rejects(runner.execute({ ...operation, input }, root, signal, identity),
      diagnostic('PATH_DENIED', 'GeoJSON is not a recipe input. Check gis_io_convert.batch availability with gis_discover_capabilities. '
        + 'Use the exact layer. For unnamed WGS84 data, download as parcels.geojson (avoid hyphens) and pass '
        + '{"items":[{"id":"parcels","profile":"vector_geojson_to_gpkg","input":"downloads/public/parcels.geojson",'
        + '"layer":"parcels","outputStem":"parcels"}],"outputDir":"runs/import","lossPolicy":"reject","failurePolicy":"atomic_batch"}. '
        + 'Use the verified Session-relative runs/import/parcels.gpkg. If unavailable, request a prepared GeoPackage.', input, root))
  }

  const missingWorker = new GdalOgrRunner({}, config, join(root, 'private-worker', 'backend.py'))
  t.after(() => missingWorker.dispose())
  const legacyInfo = { algorithm_id: 'gdal.info.raster', input: 'data/input.tif' }
  await assert.rejects(missingWorker.execute(legacyInfo, root, signal, identity),
    diagnostic('BACKEND_ERROR', 'GDAL/OGR could not complete the operation. Check the workspace and runtime.', root, 'private-worker'))
  for (const path of [privatePath, '/var/tmp/private.tif', '/output/.workspace/private.tif', 'C:\\temp\\private.tif']) {
    const reply = JSON.stringify({ success: false, code: 'FORMAT_UNSUPPORTED', message: `Cannot read ${path}` })
    assert.throws(() => runner.parseReply(reply, legacyInfo, identity),
      diagnostic('FORMAT_UNSUPPORTED', 'GDAL/OGR could not complete the operation.', path, root))
  }
})

void test('GDAL/OGR tool results discard worker prose and retain Host path guidance', async t => {
  const { GdalOgrRunner } = await import('../src/runner.ts')
  const runner = new GdalOgrRunner({}, runnerConfig(fixtureRoot.slice(0, -1)), backend)
  t.after(() => runner.dispose())
  const message = 'BenignCanary'
  const request = { algorithm_id: 'gdal.info.raster', input: 'data/input.tif' }
  for (const [code, guidance] of [
    ['PATH_DENIED', 'Path: use an accessible workspace-relative input such as `data/input.tif`. For writes, use an existing output directory and a fresh filename.'],
    ['FORMAT_UNSUPPORTED', 'GDAL/OGR could not complete the operation.'],
  ]) {
    const reply = JSON.stringify({ success: false, code, message })
    const pipeline = new ToolExecutionPipeline({
      tools: {
        executable: () => ({ execute: args => runner.parseReply(reply, args, {}) }),
        checkGuards: () => undefined,
      },
      waterfall: (...args) => args.at(-1)(),
    })
    const prepared = await pipeline.prepare({
      signal: new AbortController().signal, name: 'gis_ext_gdal_ogr.run', callId: 'test', arguments: request,
    })
    assert.equal(prepared.kind, 'dispatch')
    const { result } = await pipeline.dispatch(prepared.exec)
    assert.deepEqual(result.content, [{ type: 'text', text: `Error: ${code}: ${guidance}` }])
    assert.ok(!JSON.stringify(result.content).includes(message))
  }
})

void test('success JSON redacts paths in custom CRS names and worker text while retaining identifiers', async t => {
  const { GdalOgrRunner } = await import('../src/runner.ts')
  const runner = new GdalOgrRunner({}, runnerConfig(fixtureRoot.slice(0, -1)), backend)
  t.after(() => runner.dispose())
  const request = { algorithm_id: 'gdal.info.raster', input: 'data/tmp/input.tif' }
  const identity = { sessionId: 'session', callId: 'call' }
  for (const path of ['/tmp/private survey.prj', '/mnt/host/private.prj', 'C:\\temp\\private.prj', '\\\\host\\share\\private.prj']) {
    const reply = JSON.stringify({
      success: true, tool: 'gis_ext_gdal_ogr.run', algorithm_id: request.algorithm_id,
      provider: { name: 'GDAL Python bindings', version: '3.11.5', mode: 'python-bindings' },
      input: { path: request.input, sha256: 'a'.repeat(64), sizeBytes: 100, detectedFormat: 'GTiff' },
      outputs: [], parametersHash: 'b'.repeat(64), durationMs: 1,
      info: { crs: `PROJCS["Survey ${path}",AUTHORITY["EPSG","32654"]]`, outputCrs: 'EPSG:32654' },
      qc: { status: 'PASS', checks: ['verified'], warnings: [`Source: ${path}`] },
      provenance: { ...identity, algorithmSchemaVersion: '1', engineeringValidation: 'SCOPED_EVIDENCE',
        scientificValidation: 'UNVERIFIED' },
    })
    const result = runner.parseReply(reply, request, identity)
    assert.equal(result.info.crs, 'PROJCS["Survey [redacted]",AUTHORITY["EPSG","32654"]]')
    assert.equal(result.info.outputCrs, 'EPSG:32654')
    assert.equal(result.input.path, request.input)
    assert.deepEqual(result.qc.warnings, ['Source: [redacted]'])
    assert.doesNotMatch(JSON.stringify(result), /private|host|share/u)
  }
})

void test('an installed Recipe pins exact manifest bytes after activation advances', async (t) => {
  const { root, staged, source } = await fixture(t)
  const registryRoot = join(root, 'registry')
  const registry = new AssetRegistry(registryRoot)
  const recipePack = 'adapter-recipes'
  const recipeId = 'local-preset'
  const file = recipeId + '.json'
  async function activate(version, defaultValue, algorithm = recipe) {
    const parameters = { [parameter]: {
      type: "number", min: defaultValue, max: defaultValue, default: defaultValue,
    } }
    await writeFile(join(source, file), JSON.stringify({ schemaVersion: 1, engine, algorithm, parameters }))
    const pack = await registry.installPack({ packId: recipePack, version, kind: 'recipe', sourceDirectory: source, files: [file] })
    return (await registry.activatePack(pack.packId, pack.packDigest)).assetSnapshotDigest
  }
  const first = await activate('1', value)
  const next = await activate('2', value + 1)
  const args = { recipe: recipeId, recipePack, assetSnapshotDigest: first }
  const selected = await resolveRecipe(args, legacy, registryRoot, defaults)
  const newer = await resolveRecipe({ ...args, assetSnapshotDigest: next }, legacy, registryRoot, defaults)
  assert.equal(selected.job.values[parameter], value)
  assert.equal(newer.job.values[parameter], value + 1)
  assert.notEqual(selected.job.assetSnapshotDigest, newer.job.assetSnapshotDigest)
  await Promise.all([
    writeFile(join(staged, 'recipes.json'), selected.definitions),
    writeFile(join(staged, 'snapshot.json'), selected.pack.index),
    writeFile(join(staged, 'recipe.json'), selected.pack.bytes),
    copyFile(selected.pack.python, join(staged, 'resolver.py')),
  ])
  assert.equal(workerCheck(selected.job, staged).params[parameter], value)
  assert.deepEqual(workerCheck(newer.job, staged), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await writeFile(join(staged, 'recipe.json'), newer.pack.bytes)
  assert.deepEqual(workerCheck(selected.job, staged), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await writeFile(join(staged, 'snapshot.json'), newer.pack.index)
  assert.deepEqual(workerCheck(selected.job, staged), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveRecipe({ ...args, recipePack: '../registry' }, legacy, registryRoot, defaults), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(resolveRecipe({ ...args, recipePack: 'other' }, legacy, registryRoot, defaults), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveRecipe({ ...args, params: { [parameter]: value + 1 } }, legacy, registryRoot, defaults),
    { code: 'INVALID_PARAMETERS' })
  const wide = await activate('3', rejected)
  await assert.rejects(resolveRecipe({ ...args, assetSnapshotDigest: wide }, legacy, registryRoot, defaults), { code: 'INVALID_PARAMETERS' })
  const unknown = await activate('4', value, 'undeclared')
  await assert.rejects(resolveRecipe({ ...args, assetSnapshotDigest: unknown }, legacy, registryRoot, defaults),
    { code: 'CAPABILITY_NOT_APPROVED' })
})

void test('host GDAL 3.11.5 runs legacy and pinned recipes through the ephemeral sandbox', async (t) => {
  const { root, source } = await fixture(t)
  const assetRegistryRoot = join(root, 'registry')
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(() => {
    if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
  })
  const { GdalOgrRunner } = await import('../src/runner.ts')
  const runner = new GdalOgrRunner({}, { ...runnerConfig(root), assetRegistryRoot }, backend)
  t.after(() => runner.dispose())
  const setup = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
from osgeo import gdal, ogr, osr
from pathlib import Path
import numpy as np
import sys
root = Path(sys.argv[1])
assert gdal.VersionInfo('RELEASE_NAME') == '3.11.5'
gdal.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(26918)
with gdal.GetDriverByName('GTiff').Create(str(root / 'dem.tif'), 12, 12, 1, gdal.GDT_Float32) as tif:
    tif.SetGeoTransform((500000, 30, 0, 4500000, 0, -30))
    tif.SetSpatialRef(srs)
    tif.GetRasterBand(1).WriteArray(np.arange(144, dtype=np.float32).reshape((12, 12)))
with ogr.GetDriverByName('GPKG').CreateDataSource(str(root / 'mask.gpkg')) as gpkg:
    layer = gpkg.CreateLayer('mask', srs, ogr.wkbPolygon)
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetGeometry(ogr.CreateGeometryFromWkt('POLYGON ((500030 4499730,500270 4499730,500270 4499970,500030 4499970,500030 4499730))'))
    assert layer.CreateFeature(feature) == 0
`, root], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(setup.status, 0, setup.error?.message ?? setup.stderr)
  const signal = new AbortController().signal
  const identity = { sessionId: 'gdal-recipe-session', callId: 'gdal-recipe-call' }
  const run = (args) => runner.execute(args, root, signal, identity)
  const old = await run({ algorithm_id: 'gdal.translate.raster', input: 'dem.tif', output: 'legacy.tif', format: 'GTiff' })
  assert.equal(old.provider.version, '3.11.5')
  assert.equal(old.assetSnapshotDigest, undefined)
  assert.equal(old.outputs[0].path, 'legacy.tif')
  const oldInfo = await run({ algorithm_id: 'gdal.info.raster', input: 'dem.tif' })
  assert.equal(oldInfo.info.width, 12)
  const oldWarp = await run({ algorithm_id: 'gdal.warp.raster', input: 'dem.tif', output: 'legacy-warp.tif',
    format: 'GTiff', target_crs: 'EPSG:3857', resampling: 'near' })
  assert.equal(oldWarp.info.outputCrs, 'EPSG:3857')
  const oldVector = await run({ algorithm_id: 'ogr.translate.vector', input: 'mask.gpkg', output: 'legacy-mask.gpkg',
    format: 'GPKG', layer: 'mask' })
  assert.equal(oldVector.info.featureCount, 1)
  for (const [algorithm_id, output, options] of [
    ['gdal.translate.raster', 'translate.tif', { params: { band: 1 } }],
    ['gdal.warp.raster', 'warp.tif', { params: { targetCrs: 'EPSG:3857' } }],
    ['gdal.dem.slope', 'slope.tif', {}],
    ['gdal.dem.hillshade', 'hillshade.tif', { params: { azimuth: 270 } }],
    ['gdal.clip.raster', 'clip.tif', { params: { west: 500030, south: 4499730, east: 500270, north: 4499970 } }],
    ['gdal.cutline.raster', 'cutline.tif', { cutline: 'mask.gpkg', cutlineLayer: 'mask' }],
    ['gdal.contour.vector', 'contours.gpkg', { params: { interval: 12 } }],
    ['ogr.translate.vector', 'translate.gpkg', { input: 'mask.gpkg', layer: 'mask' }],
    ['ogr.reproject.vector', 'reproject.gpkg', { input: 'mask.gpkg', layer: 'mask', params: { targetCrs: 'EPSG:3857' } }],
    ['ogr.clip.vector', 'clip.gpkg', { input: 'mask.gpkg', layer: 'mask',
      params: { west: 500060, south: 4499760, east: 500240, north: 4499940 } }],
  ]) {
    const result = await run({ algorithm_id, input: 'dem.tif', output, assetSnapshotDigest: builtinAssetSnapshotDigest, ...options })
    assert.equal(result.outputs[0].path, output)
    assert.equal(result.assetSnapshotDigest, builtinAssetSnapshotDigest)
    assert.equal(result.qc.status, 'PASS')
  }
  const inspect = { algorithm_id: 'gdal.info.raster', input: 'dem.tif', recipe: 'gdal.info.raster', params: {} }
  await assert.rejects(run({ ...inspect, format: 'GTiff' }), {
    code: 'INVALID_ARGUMENT',
    message: 'INVALID_ARGUMENT: gdal.info.raster is read-only. Omit format and output.',
  })
  const info = await run(inspect)
  assert.equal(info.info.width, 12)
  assert.deepEqual(info.outputs, [])

  const registry = new AssetRegistry(assetRegistryRoot)
  await writeFile(join(source, 'local-slope.json'), JSON.stringify({
    schemaVersion: 1, engine, algorithm: 'gdal.dem.slope',
    parameters: { scale: { type: 'number', min: 2, max: 2, default: 2 } },
  }))
  const installed = await registry.installPack({
    packId: 'real-gdal', version: '1', kind: 'recipe', sourceDirectory: source, files: ['local-slope.json'],
  })
  const active = await registry.activatePack(installed.packId, installed.packDigest)
  const packed = await run({ algorithm_id: 'gdal.dem.slope', recipe: 'local-slope', recipePack: installed.packId,
    assetSnapshotDigest: active.assetSnapshotDigest, input: 'dem.tif', output: 'packed-slope.tif' })
  assert.equal(packed.assetSnapshotDigest, active.assetSnapshotDigest)
  assert.equal(packed.outputs[0].path, 'packed-slope.tif')
  for (const input of ['../dem.tif', 'dem;echo.tif', '/vsimem/dem.tif', 'a\\dem.tif']) {
    await assert.rejects(run({ algorithm_id: 'gdal.dem.slope', input, output: 'slope-denied.tif' }), { code: 'PATH_DENIED' })
  }
  await writeFile(join(root, 'unreadable.tif'), 'not a raster')
  await assert.rejects(run({ ...inspect, input: 'unreadable.tif' }),
    diagnostic('FORMAT_UNSUPPORTED', 'Format: use a readable single-file GeoTIFF such as `data/input.tif`.', root))
  await assert.rejects(run({ algorithm_id: 'ogr.translate.vector', input: 'mask.gpkg', output: 'layer-result.gpkg',
    layer: 'missing', params: {} }),
  diagnostic('LAYER_REQUIRED', 'Layer: set layer to a name present in the GeoPackage.', root))
  await assert.rejects(run({ algorithm_id: 'gdal.translate.raster', input: 'dem.tif', output: 'band-result.tif', params: { band: 2 } }),
    diagnostic('INVALID_PARAMETERS', 'Parameter band: select a band present in input, starting at 1.', root))

  await link(join(root, 'dem.tif'), join(root, 'linked.tif'))
  await assert.rejects(run({ algorithm_id: 'gdal.dem.slope', input: 'linked.tif', output: 'linked-result.tif' }),
    diagnostic('PATH_DENIED', 'Path: use an accessible workspace-relative input such as `data/input.tif`. For writes, use an existing output directory and a fresh filename.', root))

  const wal = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA journal_mode=WAL')
db.execute('PRAGMA wal_autocheckpoint=0')
db.execute('CREATE TABLE uncheckpointed (id INTEGER)')
db.commit()
os._exit(0)
`, join(root, 'mask.gpkg')], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(wal.status, 0, wal.error?.message ?? wal.stderr)
  await assert.rejects(run({ algorithm_id: 'ogr.translate.vector', input: 'mask.gpkg', layer: 'mask',
    output: 'wal-result.gpkg', params: {} }), { code: 'INPUT_BUSY' })

})
