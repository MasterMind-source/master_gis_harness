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

const engine = 'spatial-db'
const bbox = 'bbox_intersects_v1'
const box = { west: 1, south: 1, east: 3, north: 3 }
const native = { datasetRef: 'approved', layerRef: 'records', columns: ['name', 'seq'], filters: [], limit: 2, output: 'out.json' }
const app = new URL('../src/', import.meta.url)
const python = process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3'
const fixtureWorker = fileURLToPath(new URL('run_recipe.py', import.meta.url))

function checkWorker(dirs, request, selected, options = {}) {
  const result = spawnSync(python, ['-B', '-I', fixtureWorker, dirs.app, dirs.staged, dirs.root], {
    input: JSON.stringify({ request, recipeJob: selected?.job, ...options }), encoding: 'utf8', timeout: 10000,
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

void test('real SQLite executes the legacy and spatial recipes over an immutable GeoPackage', async (t) => {
  const dirs = await fixture(t)
  assert.equal(await resolveRecipe(native), undefined)
  const legacy = checkWorker(dirs, native)
  assert.equal(legacy.query.templateId, 'approved_attributes_v1')
  assert.equal(legacy.query.assetSnapshotDigest, undefined)
  assert.deepEqual(legacy.rows, [{ name: 'edge', seq: '9223372036854775807' }, { name: 'middle', seq: null }])
  assert.equal(legacy.truncated, true)

  for (const [recipe, params, names, truncated] of [
    [bbox, box, ['edge', 'middle'], true],
    ['bbox_within_v1', box, ['middle'], false],
    ['nearest_v1', { x: 2, y: 2, maxDistance: 1 }, ['middle', 'edge'], true],
    ['within_distance_v1', { x: 2, y: 2, maxDistance: 1 }, ['edge', 'middle'], true],
  ]) {
    const request = { ...native, recipe, params }
    const selected = await resolveRecipe(request)
    const result = checkWorker(dirs, request, selected)
    assert.deepEqual(result.rows.map(row => row.name), names)
    assert.equal(result.truncated, truncated)
    assert.equal(result.query.templateId, 'approved_attributes_v1')
    assert.equal(result.query.recipeAlgorithm, recipe)
    assert.equal(result.query.assetSnapshotDigest, builtinAssetSnapshotDigest)
    assert.equal(result.query.recipeSha256, builtinAssetSnapshotDigest)
    assert.equal(result.source.sourceHash, legacy.source.sourceHash)
  }
  const primaryKeys = { ...native, columns: ['fid'], limit: 4, recipe: 'within_distance_v1',
    params: { x: 2, y: 2, maxDistance: 1 } }
  const keyRecipe = await resolveRecipe(primaryKeys)
  assert.deepEqual(checkWorker(dirs, primaryKeys, keyRecipe).rows, [{ fid: '1' }, { fid: '2' }, { fid: '3' }])
  const request = { ...native, recipe: bbox, params: box, filters: [{ column: 'name', op: 'eq', value: "x' OR 1=1 --" }] }
  const result = checkWorker(dirs, request, await resolveRecipe(request))
  assert.deepEqual(result.rows, [])
  assert.equal(checkWorker(dirs, native, undefined, { activeJournal: true }).code, 'QUERY_REJECTED')
})

void test('undeclared SQL and identifier fields cannot enter the SQLite planner', async (t) => {
  const dirs = await fixture(t)
  const selected = await resolveRecipe({ recipe: bbox, params: box })
  for (const recipe of [
    'SELECT 1', 'SELECT 1; SELECT 2', 'DROP', 'ALTER', 'TRUNCATE', 'COPY', 'CREATE', 'GRANT', 'DO', 'EXECUTE', 'constructor',
  ]) {
    await assert.rejects(resolveRecipe({ recipe }), { code: 'CAPABILITY_NOT_APPROVED' })
  }
  const request = { ...native, recipe: bbox, params: box }
  for (const args of [
    { ...request, recipe: 'SELECT 1; SELECT 2' }, { ...request, params: { ...box, east: box.west } },
    { ...request, params: { ...box, west: '1; DROP TABLE records' } }, { ...request, params: { ...box, sql: 'EXECUTE' } },
    { ...request, sql: 'SELECT 1' }, { ...request, columns: ['name; DROP TABLE records'] },
    { ...request, filters: [{ column: 'name', op: 'EXECUTE', value: 'x' }] },
  ]) {
    assert.match(checkWorker(dirs, args, selected).code, /^(INVALID_(ARGUMENT|PARAMETERS)|CAPABILITY_NOT_APPROVED)$/u)
  }
  assert.equal(checkWorker(dirs, request).code, 'ASSET_SNAPSHOT_DRIFT')
  assert.equal(checkWorker(dirs, request, { job: { ...selected.job, recipeSha256: 'a'.repeat(64) } }).code,
    'ASSET_SNAPSHOT_DRIFT')
  await appendFile(join(dirs.app, 'recipes.json'), '\n')
  assert.equal(checkWorker(dirs, request, selected).code, 'ASSET_SNAPSHOT_DRIFT')
})

void test('pinned SQLite Recipe packs survive activation and reject drift and undeclared input', async (t) => {
  const dirs = await fixture(t)
  const root = join(dirs.root, 'registry')
  const assets = new AssetRegistry(root)
  const recipe = 'local-box'
  const recipePack = 'sqlite-presets'
  const filename = recipe + '.json'
  async function activate(version, west, extra = {}, supportingFiles = []) {
    const parameters = Object.fromEntries(Object.entries({ ...box, west }).map(([key, value]) =>
      [key, { type: 'number', min: value, max: value, default: value }]))
    const manifest = { schemaVersion: 1, engine, algorithm: bbox, parameters, ...extra }
    await writeFile(join(dirs.source, filename), JSON.stringify(manifest))
    const pack = await assets.installPack({
      packId: recipePack, version, sourceDirectory: dirs.source, files: [filename, ...supportingFiles], kind: 'recipe',
    })
    return (await assets.activatePack(recipePack, pack.packDigest)).assetSnapshotDigest
  }
  const first = await activate('1', 1)
  const latest = await activate('2', 1.5)
  const request = { ...native, recipe, recipePack, assetSnapshotDigest: first }
  const newer = { ...request, assetSnapshotDigest: latest }
  const old = await resolveRecipe(request, root)
  const next = await resolveRecipe(newer, root)
  assert.equal(old.job.values.west, 1)
  assert.equal(next.job.values.west, 1.5)
  await copyFile(old.pack.python, join(dirs.app, 'resolver.py'))
  await writeFile(join(dirs.staged, 'snapshot.json'), old.pack.index)
  await writeFile(join(dirs.staged, 'recipe.json'), old.pack.bytes)
  assert.equal(checkWorker(dirs, request, old).query.assetSnapshotDigest, first)
  assert.equal(checkWorker(dirs, newer, next).code, 'ASSET_SNAPSHOT_DRIFT')
  assert.equal(checkWorker(dirs, request, { job: { ...old.job, values: next.job.values } }).code, 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(join(dirs.staged, 'recipe.json'), next.pack.bytes)
  assert.equal(checkWorker(dirs, request, old).code, 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(join(dirs.staged, 'snapshot.json'), next.pack.index)
  assert.equal(checkWorker(dirs, request, old).code, 'ASSET_SNAPSHOT_DRIFT')
  const result = checkWorker(dirs, newer, next)
  assert.deepEqual(result.rows.map(row => row.name), ['middle', 'other-edge'])
  assert.equal(result.query.recipeSha256, next.job.recipeSha256)
  await assert.rejects(resolveRecipe({ ...request, recipePack: 'other' }, root), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(resolveRecipe({ ...request, params: { west: 1.5 } }, root), { code: 'INVALID_PARAMETERS' })
  const denied = await activate('3', 1, { algorithm: 'drop' })
  await assert.rejects(resolveRecipe({ ...request, assetSnapshotDigest: denied }, root), { code: 'CAPABILITY_NOT_APPROVED' })
  await assert.rejects(activate('4', 1, { sql: 'SELECT 1' }), { code: 'INVALID_SCHEMA' })
  await writeFile(join(dirs.source, 'query.txt'), 'SELECT 1')
  const withSql = await activate('5', 1, {}, ['query.txt'])
  await assert.rejects(resolveRecipe({ ...request, assetSnapshotDigest: withSql }, root), { code: 'INVALID_PARAMETERS' })
})
