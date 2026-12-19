import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AssetRegistry } from '../../asset-registry/src/index.ts'
import { builtinAssetSnapshotDigest, resolveRecipe } from '../src/recipes.ts'

const engine = "grass-gis"
const legacy = "r.neighbors"
const defaults = {}
const recipe = "r.slope.aspect.slope"
const parameter = "zscale"
const value = 2
const rejected = 101
const worker = fileURLToPath(new URL('../src/recipe_worker.py', import.meta.url))
const fixtureRoot = fileURLToPath(new URL('./', import.meta.url))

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
  assert.deepEqual(parsed.command, ['r.slope.aspect', '--quiet', 'elevation=source', 'slope=filtered', 'format=degrees', 'zscale=2'])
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

void test('legacy median and a slope recipe publish with the normal GRASS runner', async (t) => {
  const { root } = await fixture(t)
  const { GrassRunner } = await import('../src/runner.ts')
  const { digest, executables } = await import('../src/contract.ts')
  const { readFile } = await import('node:fs/promises')
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(() => {
    if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
  })
  await mkdir(join(root, 'runs'))
  const setup = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
from osgeo import gdal, osr
import numpy as np
import sys
srs = osr.SpatialReference()
srs.ImportFromEPSG(26918)
with gdal.GetDriverByName('GTiff').Create(sys.argv[1], 12, 12, 1, gdal.GDT_Float32) as dst:
    dst.SetGeoTransform((500000, 30, 0, 4500000, 0, -30))
    dst.SetSpatialRef(srs)
    dst.GetRasterBand(1).WriteArray(np.arange(144, dtype=np.float32).reshape((12, 12)))
`, join(root, 'dem.tif')], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(setup.status, 0, setup.error?.message ?? setup.stderr)
  const session = { id: 'recipe-session', header: { cwd: root } }
  const ctx = {
    sessions: { get: id => id === session.id ? session : undefined },
    sandboxPolicy: { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) },
  }
  const backendHashes = Object.fromEntries(await Promise.all(Object.entries(executables).map(async ([key, path]) =>
    [key, digest(await readFile(path))])))
  const runner = new GrassRunner(ctx, {
    workspaceRoot: root, datasets: [{ path: 'dem.tif', sha256: digest(await readFile(join(root, 'dem.tif'))), source: 'test GeoTIFF' }],
    backendHashes, recipeBackendHashes: { 'r.slope.aspect': digest(await readFile('/usr/lib64/grass84/bin/r.slope.aspect')) },
    maxInputBytes: 1_048_576, maxCells: 10_000, timeoutMs: 25_000,
  })
  t.after(() => runner.dispose())
  await runner.preflight()
  const region = { crs: 'EPSG:26918', west: 500000, south: 4499640, east: 500360, north: 4500000, rows: 12, cols: 12 }
  const exec = { agent: { id: session.id, session }, callId: 'recipe-call', signal: new AbortController().signal }
  const core = { region, input: 'dem.tif', moduleId: 'r.neighbors' }
  const median = await runner.execute({ ...core, outputDir: 'Median' }, exec)
  assert.equal(median.recipe, 'focal_median_3x3_v1')
  assert.equal(median.assetSnapshotDigest, undefined)
  const slope = await runner.execute({ ...core, recipe, params: { zscale: 2 }, outputDir: 'Slope' }, exec)
  assert.equal(slope.moduleId, 'r.slope.aspect')
  assert.equal(slope.assetSnapshotDigest, builtinAssetSnapshotDigest)
  assert.deepEqual(await readdir(join(root, 'runs/Slope')), ['filtered.tif', 'receipt.json'])
})
