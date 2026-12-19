import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { AssetRegistry } from '../../asset-registry/src/registry.ts'
import { builtinAssetSnapshotDigest, resolveRecipe } from '../src/recipes.ts'

const registry = new URL('../../asset-registry/', import.meta.url)
const registryApi = 'data:text/javascript,' + encodeURIComponent([
  'export { AssetSnapshotResolver } from ' + JSON.stringify(new URL('src/resolver.ts', registry).href),
  'export { validateRecipeParameters } from ' + JSON.stringify(new URL('src/manifests.ts', registry).href),
  'export { AssetRegistryError } from ' + JSON.stringify(new URL('src/errors.ts', registry).href),
].join('\n'))
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-gis-asset-registry') return { url: registryApi, shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-gis-asset-registry/package.json') {
      return { url: new URL('package.json', registry).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})

const engine = 'postgis'
const box = { west: 100000, south: 10, east: 100020, north: 30 }
const bbox = 'points_bbox_intersects_v1'
const radius = 'points_within_radius_v1'
const nearest = 'points_nearest_v1'
const native = { queryId: radius, datasetRef: 'approved', srid: 26918, center: [100010, 20], radiusM: 10, limit: 2, output: 'out' }
const { center, radiusM, limit } = native
const call = { mode: 'query', port: 5432, relationOid: 1, datasetRevision: 'test', datasetSha256: 'a'.repeat(64), center, radiusM, limit }
const app = new URL('../src/', import.meta.url)
const python = process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3'

function checkWorker(input, dirs = {}) {
  const result = spawnSync(python, ['-B', '-I', '-c', `
import importlib.util, json, sys
from pathlib import Path
app, staged = map(Path, sys.argv[1:])
spec = importlib.util.spec_from_file_location('backend', app / 'backend.py')
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)
job = json.load(sys.stdin)
points = [(1, 100000, 20), (2, 100010, 20), (3, 100011, 20), (4, 100500, 20)]
try:
    algorithm, values, receipt = backend.select_recipe(job, staged, app)
    sql, bindings = backend.plan(job, algorithm, values)
    result = backend.expected_ids(points, job, algorithm, values)
    print(json.dumps(dict(sql=sql, bindings=[v.hex() if isinstance(v, bytes) else v for v in bindings],
                          ids=[r[0] for r in result], receipt=receipt)))
except backend.Refusal as error:
    print(json.dumps(dict(code=str(error))))
`, dirs.app ?? fileURLToPath(app), dirs.staged ?? fileURLToPath(app)], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout)
}

async function fixture(t) {
  const root = await mkdtemp(join(import.meta.dirname, '.recipe-test-'))
  t.after(async () => {
    async function unseal(path) {
      await chmod(path, 0o700)
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isDirectory()) await unseal(join(path, item.name))
      }
    }
    await unseal(root)
    await rm(root, { recursive: true, force: true })
  })
  const dirs = { app: join(root, 'app'), staged: join(root, 'input'), source: join(root, 'source'), root }
  await Promise.all([dirs.app, dirs.staged, dirs.source].map(dir => mkdir(dir)))
  await Promise.all(['backend.py', 'recipe_worker.py', 'recipes.json'].map(file =>
    copyFile(new URL(file, app), join(dirs.app, file))))
  return dirs
}

void test('legacy radius and explicit nearest and bounding-box plans bind numeric inputs', async () => {
  assert.equal(await resolveRecipe(native), undefined)
  const fallback = checkWorker(call)
  assert.deepEqual(fallback.ids, [1, 2, 3])
  assert.equal(fallback.receipt, null)
  assert.match(fallback.sql, /ST_DWithin.*%s/u)
  assert.deepEqual(fallback.bindings.slice(1), [10, 3])

  for (const [recipe, params, ids] of [
    [radius, {}, [1, 2, 3]], [nearest, {}, [2, 3, 1]],
    [bbox, box, [1, 2, 3]], ['points_bbox_within_v1', box, [2, 3]],
  ]) {
    const selected = await resolveRecipe({ ...native, recipe, params })
    const reply = checkWorker({ ...call, selection: selected.selection, recipeJob: selected.job })
    assert.deepEqual(reply.ids, ids)
    assert.equal(reply.receipt.assetSnapshotDigest, builtinAssetSnapshotDigest)
    assert.equal(reply.receipt.recipeSha256, builtinAssetSnapshotDigest)
    assert.equal(reply.receipt.recipeAlgorithm, recipe)
    assert.equal((reply.sql.match(/%s/gu) ?? []).length, reply.bindings.length)
    assert.doesNotMatch(reply.sql, /;|100020/u)
    assert.equal(reply.bindings.at(-1), 3)
    if (recipe === bbox) assert.deepEqual(reply.bindings, [box.west, box.east, box.south, box.north, 3])
  }
})

void test('raw SQL and undeclared values fail in both PostGIS planners', async () => {
  const selected = await resolveRecipe({ recipe: bbox, params: box })
  for (const recipe of [
    'SELECT 1', 'SELECT 1; SELECT 2', 'DROP', 'ALTER', 'TRUNCATE', 'COPY', 'CREATE', 'GRANT', 'DO', 'EXECUTE', 'constructor',
  ]) {
    await assert.rejects(resolveRecipe({ recipe }), { code: 'CAPABILITY_NOT_APPROVED' })
    const result = checkWorker({ ...call, selection: { recipe }, recipeJob: selected.job })
    assert.equal(result.code, 'CAPABILITY_NOT_APPROVED')
  }
  for (const params of [{ ...box, sql: 'SELECT 1' }, { ...box, west: '0; DROP TABLE points' }, { ...box, east: box.west }]) {
    await assert.rejects(resolveRecipe({ recipe: bbox, params }), { code: 'INVALID_PARAMETERS' })
    assert.equal(checkWorker({ ...call, selection: { recipe: bbox, params }, recipeJob: selected.job }).code, 'INVALID_PARAMETERS')
  }
  assert.equal(checkWorker({ ...call, sql: 'SELECT 1' }).code, 'INVALID_ARGUMENT')
  await assert.rejects(resolveRecipe({ recipe: bbox, params: box, assetSnapshotDigest: 'f'.repeat(64) }),
    { code: 'ASSET_SNAPSHOT_DRIFT' })
})

void test('a hot-plug Recipe uses the selected historical digest and rejects mixed snapshot bytes', async (t) => {
  const dirs = await fixture(t)
  const root = join(dirs.root, 'registry')
  const assets = new AssetRegistry(root)
  const recipe = 'local-box'
  const recipePack = 'postgis-presets'
  const filename = recipe + '.json'
  async function activate(version, west, algorithm = bbox) {
    const parameters = Object.fromEntries(Object.entries({ ...box, west }).map(([key, value]) =>
      [key, { type: 'number', min: value, max: value, default: value }]))
    await writeFile(join(dirs.source, filename), JSON.stringify({ schemaVersion: 1, engine, algorithm, parameters }))
    const pack = await assets.installPack({ packId: recipePack, version, sourceDirectory: dirs.source, files: [filename], kind: 'recipe' })
    return (await assets.activatePack(recipePack, pack.packDigest)).assetSnapshotDigest
  }
  const first = await activate('1', box.west)
  const second = await activate('2', box.west + 1)
  const selection = { recipe, recipePack, assetSnapshotDigest: first }
  const old = await resolveRecipe(selection, root)
  const next = await resolveRecipe({ ...selection, assetSnapshotDigest: second }, root)
  assert.equal(old.job.values.west, box.west)
  assert.equal(next.job.values.west, box.west + 1)
  assert.notEqual(old.job.recipeSha256, next.job.recipeSha256)
  await copyFile(old.pack.python, join(dirs.app, 'resolver.py'))
  await writeFile(join(dirs.staged, 'snapshot.json'), old.pack.index)
  await writeFile(join(dirs.staged, 'recipe.json'), old.pack.bytes)
  const payload = { ...call, selection: old.selection, recipeJob: old.job }
  assert.deepEqual(checkWorker(payload, dirs).ids, [1, 2, 3])
  assert.equal(checkWorker({ ...call, selection: next.selection, recipeJob: next.job }, dirs).code, 'ASSET_SNAPSHOT_DRIFT')
  assert.equal(checkWorker({ ...payload, recipeJob: { ...old.job, values: next.job.values } }, dirs).code, 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(join(dirs.staged, 'recipe.json'), next.pack.bytes)
  assert.equal(checkWorker(payload, dirs).code, 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(join(dirs.staged, 'snapshot.json'), next.pack.index)
  assert.equal(checkWorker(payload, dirs).code, 'ASSET_SNAPSHOT_DRIFT')
  await assert.rejects(resolveRecipe({ ...selection, recipePack: 'other' }, root), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveRecipe({ ...selection, params: { west: box.west + 1 } }, root), { code: 'INVALID_PARAMETERS' })
  const denied = await activate('3', box.west, 'execute')
  await assert.rejects(resolveRecipe({ ...selection, assetSnapshotDigest: denied }, root), { code: 'CAPABILITY_NOT_APPROVED' })
  const builtin = await resolveRecipe({ recipe: radius })
  await appendFile(join(dirs.app, 'recipes.json'), '\n')
  assert.equal(checkWorker({ ...call, selection: builtin.selection, recipeJob: builtin.job }, dirs).code, 'ASSET_SNAPSHOT_DRIFT')
})
