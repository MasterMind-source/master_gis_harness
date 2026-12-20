import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AssetRegistry } from '../../asset-registry/src/index.ts'
import { builtinAssetSnapshotDigest, processingAlgorithms, resolveProcessingRecipe } from '../src/recipes.ts'

const backend = fileURLToPath(new URL('../src/backend.py', import.meta.url))
const python = '/usr/bin/python3'
const executable = '/usr/bin/qgis_process'
const core = { input: 'data/source.gpkg', output: 'results/out.gpkg', layer: 'parcels' }
const legacy = { ...core, algorithmId: 'native:centroids', allParts: false }
const builtin = { ...core, assetSnapshotDigest: builtinAssetSnapshotDigest }
const buffer = { ...builtin, algorithmId: 'native:buffer', parameters: { DISTANCE: 50 } }

function pythonCheck(script, data, ...paths) {
  const cwd = mkdtempSync(join(tmpdir(), 'qgis-worker-check-'))
  try {
    const result = spawnSync(python, ['-I', '-B', '-c', script, backend, ...paths], {
      cwd, input: JSON.stringify(data), encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 20,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return JSON.parse(result.stdout)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const load = `
import importlib.util, json, sys
from pathlib import Path
module = importlib.util.spec_from_file_location("qgis_worker", sys.argv[1])
worker = importlib.util.module_from_spec(module)
module.loader.exec_module(worker)
`

function workerCheck(job, staged = '', deployment = dirname(backend)) {
  return pythonCheck(load + `
try:
    spec, parameters = worker.validate_recipe(json.load(sys.stdin), Path(sys.argv[2]), Path(sys.argv[3]))
    print(json.dumps({"parameters": parameters, "output": spec.get("output", spec.get("output_mode"))}))
except worker.Refusal as error:
    print(json.dumps({"code": error.code}))
`, job, staged, deployment)
}

function workerJob(args, request) {
  return { args, assetSnapshotDigest: request.assetSnapshotDigest, builtinDigest: builtinAssetSnapshotDigest,
    recipeSha256: request.recipeSha256, parameters: request.parameters, recipePackId: request.pack?.packId }
}

test('the legacy signature and original nine recipes still resolve identically in TypeScript and Python', async () => {
  const cases = [legacy, buffer,
    { ...builtin, algorithmId: 'native:clip', overlay: 'mask.gpkg', overlayLayer: 'boundary' },
    { ...builtin, algorithmId: 'native:dissolve', parameters: { SEPARATE_DISJOINT: true } },
    { ...builtin, algorithmId: 'native:intersection', overlay: 'mask.gpkg', overlayLayer: 'boundary' },
    { ...builtin, algorithmId: 'native:fixgeometries' },
    { ...builtin, algorithmId: 'native:reprojectlayer', parameters: { TARGET_CRS: 'EPSG:4326' } },
    { assetSnapshotDigest: builtinAssetSnapshotDigest, algorithmId: 'gdal:slope', input: 'dem.tif', output: 'slope.tif' },
    { assetSnapshotDigest: builtinAssetSnapshotDigest, algorithmId: 'gdal:cliprasterbymasklayer', input: 'dem.tif', output: 'clip.tif',
      overlay: 'mask.gpkg', overlayLayer: 'boundary' },
  ]
  for (const args of cases) {
    const request = await resolveProcessingRecipe(args)
    assert.equal(request.assetSnapshotDigest, builtinAssetSnapshotDigest)
    assert.deepEqual(workerCheck(workerJob(args, request)), {
      parameters: request.parameters, output: request.outputName.endsWith('tif') ? 'tif' : 'gpkg',
    })
  }
})

test('catalog families retain algorithm lookup and mixed-format recipes retain the tool arguments', async () => {
  const definitions = JSON.parse(await readFile(join(dirname(backend), 'recipes.json'), 'utf8'))
  const categories = new Set()
  for (const [id, spec] of Object.entries(definitions)) {
    assert.match(id, /^(native|gdal|qgis|hydro):[a-z0-9_]+$/)
    assert.match(spec.family, /^[a-z]+$/)
    categories.add(spec.category)
    assert.deepEqual(Object.keys(spec.parameters), Object.keys(spec.parameterTypes))

    const requiredValues = { DISTANCE: 50, TARGET_CRS: 'EPSG:4326', PROJWIN: '0,10,0,10', EXPRESSION: '"kind" = 1' }
    const parameters = Object.fromEntries(Object.entries(spec.parameters).filter(([, rule]) => rule.required)
      .map(([key]) => [key, requiredValues[key]]))
    const args = { algorithmId: id, input: 'source.' + spec.input, output: spec.output ? 'result.' + spec.output : 'result',
      assetSnapshotDigest: builtinAssetSnapshotDigest, parameters,
      ...(spec.input === 'gpkg' ? { layer: 'features' } : {}),
      ...(spec.overlay ? { overlay: 'other.gpkg', overlayLayer: 'other' } : {}) }
    const request = await resolveProcessingRecipe(args)
    assert.equal(request.sourceName, args.input)
    if (spec.output_mode === 'directory') {
      assert.deepEqual(request.directoryFiles.map(file => file.relativePath),
        Object.keys(spec.outputs).filter(name => spec.outputs[name].required))
    } else {
      assert.equal(request.outputName, args.output)
    }
    assert.deepEqual(workerCheck(workerJob(args, request)), { parameters: request.parameters, output: spec.output ?? 'directory' })
  }
  assert.deepEqual(categories, new Set(['vector', 'raster', 'terrain', 'cartography', 'hydrology']))
  assert.deepEqual(processingAlgorithms, Object.keys(definitions))
})

test('the previous builtin snapshot still verifies its single-file recipes', async () => {
  const snapshot = '16d6f615a9c3502b2b30676ba6ccaee2260a5a8d287018a23629862dd63e88cf'
  const args = { ...buffer, assetSnapshotDigest: snapshot }
  const request = await resolveProcessingRecipe(args)
  assert.equal(request.recipeSha256, snapshot)
  assert.deepEqual(workerCheck(workerJob(args, request)), { parameters: request.parameters, output: 'gpkg' })
  const hydro = { algorithmId: 'hydro:watershed_bundle', input: 'dem.tif', output: 'basin', assetSnapshotDigest: snapshot }
  await assert.rejects(resolveProcessingRecipe(hydro), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ args: hydro, builtinDigest: builtinAssetSnapshotDigest, assetSnapshotDigest: snapshot,
    recipeSha256: snapshot }), { code: 'ASSET_SNAPSHOT_DRIFT' })
})

test('the worker refuses unsafe expression and extent syntax before dispatch', async () => {
  for (const [algorithmId, input, key, good, invalid] of [
    ['native:extractbyexpression', 'source.gpkg', 'EXPRESSION', '"kind" = 1',
      ["attribute(get_feature('other', 'id', 1), 'kind') = 1", '"kind" = 1 OR true', "\"kind\" = 'file:///etc'"]],
    ['gdal:cliprasterbyextent', 'source.tif', 'PROJWIN', '0,10,0,10',
      ['0,10,0,10 [EPSG:4326]', '0,inf,0,10', '0,10,0,10,1']],
  ]) {
    const args = { algorithmId, input, output: 'out.' + input.split('.').at(-1), assetSnapshotDigest: builtinAssetSnapshotDigest,
      ...(input.endsWith('gpkg') ? { layer: 'features' } : {}), parameters: { [key]: good } }
    const job = workerJob(args, await resolveProcessingRecipe(args))
    for (const value of invalid) {
      const parameters = { [key]: value }
      assert.deepEqual(workerCheck({ ...job, args: { ...args, parameters }, parameters }), { code: 'INVALID_PARAMETERS' })
    }
  }
})

test('both sides reject absent, forged or mismatched snapshot and parameter data', async () => {
  const request = await resolveProcessingRecipe(buffer)
  const job = workerJob(buffer, request)
  assert.deepEqual(workerCheck({ ...job, assetSnapshotDigest: undefined }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ ...job, builtinDigest: 'a'.repeat(64) }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ ...job, recipeSha256: 'a'.repeat(64) }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ ...job, parameters: { ...job.parameters, DISTANCE: 500 } }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(workerCheck({ ...job, args: { ...buffer, algorithmId: 'grass:unchecked' } }), { code: 'CAPABILITY_NOT_APPROVED' })
  assert.deepEqual(workerCheck({ ...job, args: { ...buffer, parameters: { DISTANCE: true } } }), { code: 'INVALID_PARAMETERS' })
  for (const [args, code] of [
    [{ ...buffer, assetSnapshotDigest: undefined }, 'ASSET_SNAPSHOT_DRIFT'],
    [{ ...buffer, assetSnapshotDigest: 'a'.repeat(64) }, 'ASSET_SNAPSHOT_DRIFT'],
    [{ ...buffer, algorithmId: 'constructor' }, 'CAPABILITY_NOT_APPROVED'],
    [{ ...buffer, input: 'data/../source.gpkg' }, 'PATH_DENIED'],
    [{ ...buffer, layer: 'roads|subset=1' }, 'INVALID_ARGUMENT'],
    [{ ...buffer, overlay: 'other.gpkg' }, 'INVALID_ARGUMENT'],
    [{ ...buffer, output: buffer.input }, 'OUTPUT_EXISTS'],
    [{ ...buffer, parameters: { DISTANCE: NaN } }, 'INVALID_PARAMETERS'],
    [{ ...buffer, parameters: { DISTANCE: 50, OUTPUT: '/tmp/out' } }, 'INVALID_PARAMETERS'],
    [{ ...buffer, parameters: { DISTANCE: 50, SEGMENTS: 1.5 } }, 'INVALID_PARAMETERS'],
    [{ ...builtin, algorithmId: 'native:reprojectlayer', parameters: { TARGET_CRS: '+init=custom' } }, 'INVALID_PARAMETERS'],
  ]) await assert.rejects(resolveProcessingRecipe(args), { code })
})

test('hot-plug packs keep old snapshots pinned and the worker detects tampered indexes, recipes and selectors', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'qgis-recipes-'))
  t.after(async () => {
    async function unseal(path) {
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await unseal(join(path, entry.name))
      }
    }
    await unseal(folder)
    await rm(folder, { recursive: true, force: true })
  })
  const root = join(folder, 'registry')
  const source = join(folder, 'source')
  const stage = join(folder, 'input')
  const deployment = join(folder, 'app')
  await Promise.all([source, stage, deployment].map(path => mkdir(path)))
  const registry = new AssetRegistry(root)
  const recipeId = 'parcel-buffer'
  const manifest = join(source, recipeId + '.json')
  async function activate(version, parameters, algorithm = 'native:buffer') {
    await writeFile(manifest, JSON.stringify({ schemaVersion: 1, engine: 'qgis-processing', algorithm, parameters }))
    const pack = await registry.installPack({ packId: 'qgis-recipes', version, kind: 'recipe', sourceDirectory: source,
      files: [recipeId + '.json'] })
    return (await registry.activatePack(pack.packId, pack.packDigest)).assetSnapshotDigest
  }
  const first = await activate('1', { DISTANCE: { type: 'number', min: 1, max: 100, default: 12 } })
  const second = await activate('2', { DISTANCE: { type: 'number', min: 1, max: 100, default: 45 } })
  assert.notEqual(first, second)
  const args = { ...buffer, parameters: {}, recipeId, assetSnapshotDigest: first }
  const pinned = await resolveProcessingRecipe(args, root)
  const newest = await resolveProcessingRecipe({ ...args, assetSnapshotDigest: second }, root)
  assert.equal(pinned.parameters.DISTANCE, 12)
  assert.equal(newest.parameters.DISTANCE, 45)
  assert.notEqual(pinned.recipeSha256, newest.recipeSha256)
  await assert.rejects(resolveProcessingRecipe({ ...args, parameters: { DISTANCE: 101 } }, root), { code: 'INVALID_PARAMETERS' })
  await assert.rejects(resolveProcessingRecipe({ ...args, assetSnapshotDigest: 'a'.repeat(64) }, root), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveProcessingRecipe({ ...args, recipeId: 'other-id' }, root), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveProcessingRecipe({ ...args, algorithmId: 'native:dissolve' }, root), { code: 'CAPABILITY_NOT_APPROVED' })
  await Promise.all([
    copyFile(pinned.pack.python, join(deployment, 'resolver.py')),
    copyFile(join(dirname(backend), 'recipes.json'), join(deployment, 'recipes.json')),
    writeFile(join(stage, 'snapshot.json'), pinned.pack.index),
    writeFile(join(stage, 'recipe.json'), pinned.pack.recipe),
  ])
  const job = workerJob(args, pinned)
  assert.deepEqual(workerCheck(job, stage, deployment), { parameters: pinned.parameters, output: 'gpkg' })
  assert.deepEqual(workerCheck(workerJob({ ...args, assetSnapshotDigest: second }, newest), stage, deployment),
    { code: 'ASSET_SNAPSHOT_DRIFT' })
  await writeFile(join(stage, 'recipe.json'), newest.pack.recipe)
  assert.deepEqual(workerCheck(job, stage, deployment), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await writeFile(join(stage, 'snapshot.json'), newest.pack.index)
  assert.deepEqual(workerCheck(job, stage, deployment), { code: 'ASSET_SNAPSHOT_DRIFT' })

  const unsafe = await activate('3', { DISTANCE: { type: 'number', min: 1, max: 1e6, default: 999_999 } })
  await assert.rejects(resolveProcessingRecipe({ ...args, assetSnapshotDigest: unsafe }, root), { code: 'INVALID_PARAMETERS' })
})

test('the installed QGIS runtime declares the recipe parameter types, defaults and output types', {
  skip: !existsSync(python) || !existsSync(executable),
}, async () => {
  const all = JSON.parse(await readFile(join(dirname(backend), 'recipes.json'), 'utf8'))
  const definitions = Object.fromEntries(Object.entries(all).filter(([, spec]) => !spec.engine))
  const result = pythonCheck(load + `
definitions = json.load(sys.stdin)
help_json = json.loads(worker.command([sys.argv[2], '--json', '--skip-loading-plugins', '--no-python', 'help', 'native:centroids']))
version = help_json['qgis_version']
results = {}
for name, spec in definitions.items():
    try:
        worker.check_parameters(sys.argv[2], version, name, spec)
        results[name] = "OK"
    except (worker.Refusal, KeyError) as error:
        results[name] = str(error)
print(json.dumps(results))
`, definitions, executable)
  assert.deepEqual(result, Object.fromEntries(Object.keys(definitions).map(id => [id, 'OK'])))
})

test('headless QGIS writes artifacts with verified geometry, CRS and raster grids across all four categories', {
  skip: !existsSync(python) || !existsSync(executable),
}, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qgis-worker-smoke-'))
  try {
    const smoke = fileURLToPath(new URL('./worker-smoke.py', import.meta.url))
    const result = spawnSync(python, ['-I', '-B', smoke, backend, executable], {
      cwd, env: { ...process.env, QT_QPA_PLATFORM: 'offscreen' }, encoding: 'utf8', timeout: 120_000,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.equal(JSON.parse(result.stdout).length, 24)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
