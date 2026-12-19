import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { chmod, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AssetRegistry } from '../../asset-registry/src/registry.ts'
import { AssetSnapshotResolver } from '../../asset-registry/src/resolver.ts'
import { validateRecipeParameters } from '../../asset-registry/src/manifests.ts'
import { admittedRequest, builtinAssetSnapshotDigest, resolveRecipe, sameRecipe } from '../src/recipes.ts'

const backend = fileURLToPath(new URL('../src/backend.py', import.meta.url))
const python = fileURLToPath(new URL('../../asset-registry/host/resolver.py', import.meta.url))
const legacy = { dataset_ref: 'approved', output_name: 'report' }
const operation = 'dtm'
const key = 'resolution_cm'
const loadRegistry = async () => ({ registry: { AssetSnapshotResolver, validateRecipeParameters }, python })
const script = `
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json
import sys

spec = spec_from_file_location('worker', sys.argv[1])
worker = module_from_spec(spec)
spec.loader.exec_module(worker)
try:
    operation, values, identity = worker.resolve_recipe(json.load(sys.stdin), Path(sys.argv[2]))
    plan = worker.command_for(operation, values, '/tmp/datasets')
    print(json.dumps(dict(identity=identity, values=values, plan=plan)))
except worker.RecipeError as error:
    print(json.dumps(dict(code=str(error))))
`

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'opendronemap-recipes-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  for (const [file, bytes] of Object.entries(files)) writeFileSync(join(directory, file), bytes)
  const check = (job) => {
    const result = spawnSync('python3', ['-B', '-c', script, backend, directory], {
      input: JSON.stringify(job), encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { directory, check }
}

void test('legacy selector and builtin plans keep the default operation and bound added options', async (t) => {
  assert.equal(admittedRequest(legacy), true)
  const original = await resolveRecipe(legacy)
  assert.equal(original.legacy, true)
  assert.equal(original.identity.algorithm, 'dataset')
  assert.equal(original.identity.assetSnapshotDigest, builtinAssetSnapshotDigest)
  const { check } = fixture(t, original.files)
  const baseline = check(original.job)
  assert.equal(sameRecipe(original.identity, baseline.identity), true)
  assert.deepEqual(baseline.plan, ['--project-path', '/tmp/datasets', 'survey', '--end-with', 'dataset', '--max-concurrency', '1'])
  const orthophoto = await resolveRecipe({ recipeId: 'orthophoto', assetSnapshotDigest: builtinAssetSnapshotDigest,
    parameters: { resolution_cm: 25 } })
  assert.deepEqual(check(orthophoto.job).plan.slice(-2), ['--orthophoto-resolution', '25'])
  const dsm = await resolveRecipe({ recipeId: 'dsm', assetSnapshotDigest: builtinAssetSnapshotDigest })
  assert.deepEqual(check(dsm.job).plan.slice(-3), ['--dsm', '--dem-resolution', '20'])
  const mesh = await resolveRecipe({ recipeId: 'textured_model', assetSnapshotDigest: builtinAssetSnapshotDigest })
  assert.equal(check(mesh.job).plan.at(-1), '--use-3dmesh')
  assert.deepEqual(check({ ...original.job, builtinDigest: '0'.repeat(64) }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(check({ ...original.job, algorithm: 'run_custom' }), { code: 'ASSET_SNAPSHOT_DRIFT' })
})

void test('refuse paths, shell syntax, undeclared executable selectors and unsafe values before execution', async (t) => {
  for (const path of ['../../outside', '/tmp/run', 'runs/../other', 'result;echo', 'result\n']) {
    assert.equal(admittedRequest({ ...legacy, output_name: path }), false)
  }
  assert.equal(admittedRequest({ ...legacy, command: 'custom-command' }), false)
  const selected = { recipeId: operation, assetSnapshotDigest: builtinAssetSnapshotDigest }
  const clean = await resolveRecipe(selected)
  const { check } = fixture(t, clean.files)
  await assert.rejects(resolveRecipe({ recipeId: operation }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  for (const recipeId of ['run_custom', 'a;echo', '../outside']) {
    await assert.rejects(resolveRecipe({ ...selected, recipeId }), { code: 'CAPABILITY_NOT_APPROVED' })
  }
  for (const parameters of [{ flags: '--config' }, { [key]: 1000 }, { [key]: '8;echo' }, { [key]: true }]) {
    await assert.rejects(resolveRecipe({ ...selected, parameters }), { code: 'INVALID_PARAMETERS' })
    assert.deepEqual(check({ ...clean.job, supplied: parameters }), { code: 'INVALID_PARAMETERS' })
  }
  assert.deepEqual(check({ ...clean.job, parameters: { ...clean.job.parameters, [key]: 1000 } }),
    { code: 'ASSET_SNAPSHOT_DRIFT' })
})

void test('a hot-plug pack pins its version on both sides and rejects drift and expanded capability', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'opendronemap-packs-'))
  async function unseal(path) {
    await chmod(path, 0o700)
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await unseal(join(path, entry.name))
    }
  }
  t.after(async () => {
    await unseal(temp)
    rmSync(temp, { force: true, recursive: true })
  })
  const root = join(temp, 'registry')
  const source = join(temp, 'source')
  mkdirSync(source)
  const registry = new AssetRegistry(root)
  const recipeId = 'approved-preset'
  const file = recipeId + '.json'
  async function activate(version, value, algorithm = operation, engine = 'opendronemap', name = key) {
    writeFileSync(join(source, file), JSON.stringify({ schemaVersion: 1, engine, algorithm,
      parameters: { [name]: { type: 'number', min: 5, max: Math.max(100, value), default: value } } }))
    const pack = await registry.installPack({ packId: 'opendronemap-presets', version, kind: 'recipe', sourceDirectory: source, files: [file] })
    return (await registry.activatePack(pack.packId, pack.packDigest)).assetSnapshotDigest
  }
  const first = await activate('1', 15)
  const second = await activate('2', 45)
  const read = async (assetSnapshotDigest) => resolveRecipe({ recipeId, assetSnapshotDigest }, root, loadRegistry)
  const old = await read(first)
  const newest = await read(second)
  assert.equal(old.job.parameters[key], 15)
  assert.equal(newest.job.parameters[key], 45)
  assert.notEqual(old.identity.recipeSha256, newest.identity.recipeSha256)
  const { directory, check } = fixture(t, old.files)
  assert.deepEqual(check(old.job).identity, old.identity)
  assert.deepEqual(check(newest.job), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(read('0'.repeat(64)), { code: 'ASSET_SNAPSHOT_DRIFT' })
  const unsafe = await activate('3', 1000)
  const other = await activate('4', 15, 'run_custom')
  const wrongEngine = await activate('5', 15, operation, 'other-engine')
  const unknownParameter = await activate('6', 15, operation, 'opendronemap', 'rawFlags')
  await assert.rejects(read(unsafe), { code: 'INVALID_PARAMETERS' })
  await assert.rejects(read(other), { code: 'CAPABILITY_NOT_APPROVED' })
  await assert.rejects(read(wrongEngine), { code: 'CAPABILITY_NOT_APPROVED' })
  await assert.rejects(read(unknownParameter), { code: 'INVALID_PARAMETERS' })
  function stageRejected(assetSnapshotDigest, algorithm, values) {
    const snapshot = join(root, 'snapshots', assetSnapshotDigest)
    const index = readFileSync(join(snapshot, 'snapshot.json'))
    const pack = JSON.parse(index).activePacks[0]
    const recipe = readFileSync(join(snapshot, 'assets', pack.packId, file))
    writeFileSync(join(directory, 'snapshot.json'), index)
    writeFileSync(join(directory, 'recipe.json'), recipe)
    return check({ ...old.job, assetSnapshotDigest, algorithm,
      recipeSha256: pack.files[0].sha256, parameters: values })
  }
  assert.deepEqual(stageRejected(other, 'run_custom', {}), { code: 'CAPABILITY_NOT_APPROVED' })
  assert.deepEqual(stageRejected(wrongEngine, operation, {}), { code: 'CAPABILITY_NOT_APPROVED' })
  assert.deepEqual(stageRejected(unsafe, operation, {}), { code: 'INVALID_PARAMETERS' })
  assert.deepEqual(stageRejected(unknownParameter, operation, {}), { code: 'INVALID_PARAMETERS' })
  writeFileSync(join(directory, 'snapshot.json'), old.files['snapshot.json'])
  const payload = join(directory, 'recipe.json')
  writeFileSync(payload, newest.files['recipe.json'])
  assert.deepEqual(check(old.job), { code: 'ASSET_SNAPSHOT_DRIFT' })
  writeFileSync(payload, old.files['recipe.json'])
  writeFileSync(join(directory, 'snapshot.json'), newest.files['snapshot.json'])
  assert.deepEqual(check(old.job), { code: 'ASSET_SNAPSHOT_DRIFT' })
})
