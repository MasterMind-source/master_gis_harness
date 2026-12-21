import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { emitReceiptV2, matchesReceiptV2, renderVerifiedFacts, type VerifiedFact } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'
import { AssetRegistry, AssetSnapshotResolver, validateRecipeParameters, type AssetPackKind, type BuiltinAssets } from '../src/index.ts'
import { encode, packIndex, sha256, snapshotIndex } from '../src/validation.ts'

const run = promisify(execFile)
const worker = fileURLToPath(new URL('../host/', import.meta.url))
const agriculture = 'rs-app-agriculture'
const gis = fileURLToPath(new URL('../../', import.meta.url))

void test('hardware advisory receipts verify the profile and cannot assert an artifact', () => {
  const gpu = { detected: true, runnableInSandbox: false }
  const value = emitReceiptV2({
    success: true, plugin: 'gis-hardware-advisor', pluginVersion: '0.2.2-rc.1', tool: 'gis_hardware_advise',
    callId: 'advise', sessionId: null,
    profile: {
      cpu: { logicalCores: 8 }, ram: { availableMiB: 2048 },
      sandbox: { bwrap: true, oci: false, gpuPassthrough: false },
      backends: { cuda: gpu, rocm: gpu, mps: gpu, cpu: { detected: true, runnableInSandbox: true } },
    },
    advice: { recommendedBackend: 'cpu' },
  })
  assert.equal(matchesReceiptV2(value), true)
  assert.equal(value.verifiedFacts.length, 13)
  assert.equal(matchesReceiptV2({ ...value, output: { path: 'unrelated.gpkg' } }), false)
  assert.equal(matchesReceiptV2({ ...value, profile: { ...value.profile, cpu: { logicalCores: 16 } } }), false)
})

const agricultureProfile = z.looseObject({ states: z.record(z.string(), z.string()) })
const refusal = z.object({ code: z.string() })

const builtinPath = (id: string) => join(gis, id, 'src', 'backend-profile.json')
const recipe = {
  schemaVersion: 1, engine: 'qgis', algorithm: 'native:centroids',
  parameters: {
    parts: { type: 'integer', min: 1, max: 4, required: true },
    tolerance: { type: 'number', min: 0, max: 2.5, default: 0.25 },
    label: { type: 'string', minLength: 1, maxLength: 8, default: '地🗺' },
    allParts: { type: 'boolean', default: false },
  },
}
const python = `
import json, sys
sys.path.insert(0, sys.argv[1])
from resolver import AssetSnapshotResolver, AssetRegistryError, validate_recipe_parameters
root, digest, builtin, queries = sys.argv[2:]
try:
    resolver = AssetSnapshotResolver(root, digest, json.loads(builtin))
    out = []
    for kind, asset_id, *args in json.loads(queries):
        if kind == 'profile':
            out.append(resolver.resolve_dataset_profile(asset_id))
        else:
            found = resolver.resolve_recipe(asset_id)
            out.append(found if not args else validate_recipe_parameters(found['recipe'], args[0]))
except AssetRegistryError as error:
    out = {'code': error.code, 'path': error.path}
print(json.dumps(out, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
`

async function pythonRead(root: string, digest: string, builtins: BuiltinAssets, queries: unknown[]): Promise<string> {
  const { stdout } = await run(process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3', [
    '-IBc', python, worker, root, digest, JSON.stringify(builtins), JSON.stringify(queries),
  ])
  return stdout.trimEnd()
}

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'gis-asset-snapshot-'))
  t.after(async () => {
    async function unseal(path: string): Promise<void> {
      await chmod(path, 0o700)
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isDirectory()) await unseal(join(path, item.name))
      }
    }
    await unseal(parent)
    await rm(parent, { recursive: true })
  })
  const root = join(parent, 'registry')
  const importRoot = join(parent, 'imports')
  await mkdir(importRoot)
  return {
    parent, root, importRoot, registry: new AssetRegistry(root),
    stage: async (packId: string, kind: AssetPackKind, manifest: string, value: object, version = '1') => {
      const sourceDirectory = join(importRoot, `${packId}-${version}`)
      await mkdir(sourceDirectory)
      const file = `${manifest}.json`
      await writeFile(join(sourceDirectory, file), encode(value))
      return { packId, version, kind, sourceDirectory, files: [file] }
    },
  }
}

void test('both readers resolve the same builtin and pinned snapshot bytes and validate recipe inputs', async (t) => {
  const { root, registry, stage } = await fixture(t)
  const bytes = await readFile(builtinPath(agriculture))
  const original = agricultureProfile.parse(JSON.parse(bytes.toString()))
  const builtins = { profiles: { [agriculture]: { path: builtinPath(agriculture), sha256: sha256(bytes) } } }
  const initial = await registry.getActiveSnapshot()
  const empty = await AssetSnapshotResolver.open(root, initial.assetSnapshotDigest, builtins)
  const fallback = await empty.resolveDatasetProfile(agriculture)
  assert.equal(fallback.source, 'builtin')
  assert.equal(fallback.sha256, sha256(bytes))
  assert.deepEqual(fallback.profile, original)
  assert.equal(await pythonRead(root, initial.assetSnapshotDigest, builtins, [['profile', agriculture]]), JSON.stringify([fallback]))

  const extended = { ...original, states: { ...original.states, HI: 'Hawaii' } }
  const profilePack = await registry.installPack(await stage('profile-overrides', 'dataset-profile', agriculture, extended))
  await registry.activatePack(profilePack.packId, profilePack.packDigest)
  const recipePack = await registry.installPack(await stage('qgis-recipes', 'recipe', 'centroids', recipe))
  const active = await registry.activatePack(recipePack.packId, recipePack.version)
  const pinned = await AssetSnapshotResolver.open(root, active.assetSnapshotDigest, builtins)
  await registry.rollback(initial.assetSnapshotDigest)
  const profile = await pinned.resolveDatasetProfile(agriculture)
  const resolvedRecipe = await pinned.resolveRecipe('centroids')
  assert.deepEqual(profile, {
    assetSnapshotDigest: active.assetSnapshotDigest, profileId: agriculture, source: 'snapshot',
    sha256: sha256(encode(extended)), profile: extended,
  })
  assert.deepEqual(resolvedRecipe, {
    assetSnapshotDigest: active.assetSnapshotDigest, recipeId: 'centroids', source: 'snapshot',
    sha256: sha256(encode(recipe)), recipe,
  })
  const settings = validateRecipeParameters(resolvedRecipe.recipe, { parts: 2 })
  assert.deepEqual(settings, { parts: 2, tolerance: 0.25, label: '地🗺', allParts: false })
  assert.equal(await pythonRead(root, active.assetSnapshotDigest, builtins,
    [['profile', agriculture], ['recipe', 'centroids'], ['recipe', 'centroids', { parts: 2 }]]),
  JSON.stringify([profile, resolvedRecipe, settings]))
  assert.deepEqual(await empty.resolveDatasetProfile(agriculture), fallback)
  for (const input of [{}, { parts: 5 }, { parts: true }, { parts: 1.5 }, { parts: 1, tolerance: '1' },
    { parts: 1, allParts: 'false' }, { parts: 1, label: '012345678' }, { parts: 1, script: 'unrecognized' }]) {
    assert.throws(() => validateRecipeParameters(resolvedRecipe.recipe, input), { code: 'INVALID_PARAMETERS' })
    assert.equal(refusal.parse(JSON.parse(await pythonRead(root, active.assetSnapshotDigest, builtins,
      [['recipe', 'centroids', input]]))).code, 'INVALID_PARAMETERS')
  }
})

void test('all 15 rs-app backend-profile.json files satisfy the shared schema', async (t) => {
  const { root, registry } = await fixture(t)
  const ids = (await readdir(gis)).filter(id => id.startsWith('rs-app-')).sort()
  assert.equal(ids.length, 15)
  const profiles = Object.fromEntries(await Promise.all(ids.map(async (id) => {
    const path = builtinPath(id)
    return [id, { path, sha256: sha256(await readFile(path)) }] as const
  })))
  const { assetSnapshotDigest } = await registry.getActiveSnapshot()
  const resolver = await AssetSnapshotResolver.open(root, assetSnapshotDigest, { profiles })
  const resolved = await Promise.all(ids.map(id => resolver.resolveDatasetProfile(id)))
  assert.deepEqual(JSON.parse(await pythonRead(root, assetSnapshotDigest, { profiles }, ids.map(id => ['profile', id]))), resolved)
  assert.deepEqual(resolved.map(profile => profile.sha256), ids.map(id => profiles[id]?.sha256))
})

void test('both readers refuse missing, corrupt and invalid-schema snapshots before falling back', async (t) => {
  const { root, registry, stage } = await fixture(t)
  const bytes = await readFile(builtinPath(agriculture))
  const builtins = { profiles: { [agriculture]: { path: builtinPath(agriculture), sha256: sha256(bytes) } } }
  const empty = await registry.getActiveSnapshot()
  const pack = await registry.installPack(await stage('profiles', 'dataset-profile', agriculture, agricultureProfile.parse(JSON.parse(bytes.toString()))))
  const { assetSnapshotDigest: pinned } = await registry.activatePack(pack.packId, pack.version)
  const queries = [['profile', agriculture]]
  const resolver = await AssetSnapshotResolver.open(root, pinned, builtins)
  const file = join(root, 'snapshots', pinned, 'assets', pack.packId, `${agriculture}.json`)
  await chmod(file, 0o600)
  const original = await readFile(file)
  const corrupt = Buffer.from(original)
  corrupt[0] = 0x5b
  await writeFile(file, corrupt)
  await assert.rejects(resolver.resolveDatasetProfile(agriculture), { code: 'INTEGRITY_ERROR' })
  assert.equal(refusal.parse(JSON.parse(await pythonRead(root, pinned, builtins, queries))).code, 'INTEGRITY_ERROR')

  const nonexisting = 'a'.repeat(64)
  await assert.rejects(AssetSnapshotResolver.open(root, nonexisting, builtins), { code: 'NOT_FOUND' })
  assert.equal(refusal.parse(JSON.parse(await pythonRead(root, nonexisting, builtins, queries))).code, 'NOT_FOUND')
  const index = join(root, 'snapshots', pinned, 'snapshot.json')
  await chmod(index, 0o600)
  await writeFile(index, await readFile(join(root, 'snapshots', empty.assetSnapshotDigest, 'snapshot.json')))
  await assert.rejects(AssetSnapshotResolver.open(root, pinned, builtins), { code: 'INTEGRITY_ERROR' })
  assert.equal(refusal.parse(JSON.parse(await pythonRead(root, pinned, builtins, queries))).code, 'INTEGRITY_ERROR')

  const unsafeRecipe = { ...recipe, parameters: { ...recipe.parameters, parts: { type: 'integer', min: 1, max: 4, default: 5 } } }
  await assert.rejects(registry.installPack(await stage('invalid', 'recipe', 'centroids', unsafeRecipe)), { code: 'INVALID_SCHEMA' })
  for (const [kind, id, invalid] of [
    ['recipe', 'centroids', unsafeRecipe],
    ['dataset-profile', agriculture, { variant: 'variant', python: '3', limits: { timeoutMs: false } }],
  ] as const) {
    const manifest = encode(invalid)
    const path = `${id}.json`
    const legacy = packIndex('legacy', '1', kind, [{ path, sha256: sha256(manifest), size: manifest.length }])
    const snapshot = snapshotIndex([legacy])
    const dir = join(root, 'snapshots', snapshot.assetSnapshotDigest)
    const payload = join(dir, 'assets', legacy.packId)
    await mkdir(payload, { recursive: true })
    await writeFile(join(payload, path), manifest)
    await writeFile(join(dir, 'snapshot.json'), encode(snapshot))
    const opened = await AssetSnapshotResolver.open(root, snapshot.assetSnapshotDigest, builtins)
    await assert.rejects(kind === 'recipe' ? opened.resolveRecipe(id) : opened.resolveDatasetProfile(id), { code: 'INVALID_SCHEMA' })
    assert.equal(refusal.parse(JSON.parse(await pythonRead(root, snapshot.assetSnapshotDigest, builtins,
      [[kind === 'recipe' ? 'recipe' : 'profile', id]]))).code, 'INVALID_SCHEMA')
  }
})

void test('duplicate active manifest IDs leave the previous generation intact', async (t) => {
  const { registry, stage } = await fixture(t)
  for (const pack of ['one', 'two']) await registry.installPack(await stage(pack, 'recipe', 'centroids', recipe))
  const initial = await registry.activatePack('one', '1')
  await assert.rejects(registry.activatePack('two', '1'), { code: 'INVALID_SCHEMA' })
  assert.deepEqual(await registry.getActiveSnapshot(), initial)
})

void test('Cordis-loaded asset tools emit v2 receipts through native execution', async (t) => {
  const { parent, root, importRoot, stage } = await fixture(t)
  const staged = await stage('qgis', 'recipe', 'centroids', recipe)
  await symlink(staged.sourceDirectory, join(importRoot, 'linked'))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, tools: Tools, systemPrompt: SystemPrompt, native: Native })
  const yml = join(parent, 'cordis.yml')
  const config = [
    { id: 'prompt', name: 'cordis:systemPrompt' },
    { id: 'tools', name: 'cordis:tools' },
    { id: 'executor', name: 'cordis:native' },
    { id: 'asset-registry', name: new URL('../src/index.ts', import.meta.url).href, config: { root, importRoot } },
  ]
  await writeFile(yml, JSON.stringify(config))
  const composition = await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(yml).href } })
  await ctx.loader.await()
  const ops = ['activate', 'install', 'list', 'rollback', 'uninstall']
  assert.deepEqual(ctx.tools.schemas().map(tool => tool.name).sort(), ops.map(op => `gis.asset.${op}`))

  let ordinal = 0
  async function execute(op: string, args: object) {
    const id = ToolCallId(`asset-${++ordinal}`)
    const tool = `gis.asset.${op}`
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name: tool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal })
    const entry = batch.results[0]
    assert.ok(entry)
    return { result: entry.result, id, tool }
  }

  async function checked(op: string, args: object, expectedFacts: string[]) {
    const { result, id, tool } = await execute(op, args)
    assert.ok(!result.isError, JSON.stringify(result))
    const value = result.value
    assert.ok(value && typeof value === 'object' && !Array.isArray(value))
    const { success, plugin, pluginVersion, tool: toolId, callId, sessionId, receiptVersion, deliveryCard, verifiedFacts,
      ...readback } = value
    assert.equal(receiptVersion, 'gis.receipt.v2')
    assert.equal(success, true)
    assert.equal(plugin, 'gis-asset-registry')
    assert.equal(callId, id)
    assert.equal(toolId, tool)
    assert.ok(Array.isArray(verifiedFacts))
    const facts = verifiedFacts as VerifiedFact[]
    assert.deepEqual(facts.map(fact => fact.name), expectedFacts)
    assert.equal(deliveryCard, renderVerifiedFacts(facts))
    assert.equal(matchesReceiptV2(value), true)
    assert.equal(matchesReceiptV2({ ...value, deliveryCard: 'tampered' }), false)
    const identity = { success, plugin, pluginVersion, tool: toolId, callId, sessionId }
    const hash = sha256(Buffer.from(JSON.stringify([identity, readback])))
    for (const fact of facts) {
      assert.equal(fact.readbackHash, hash)
      assert.equal(fact.value, readback[fact.sourceField])
      assert.equal(fact.formulaVersion, '1')
    }
    const block = result.content[0]
    assert.ok(block?.type === 'text')
    assert.deepEqual(JSON.parse(block.text), value)
    return readback
  }

  const listFacts = ['generation', 'activePackCount', 'installedPackCount', 'profileCount', 'recipeCount', 'integrityVerified']
  const initial = await checked('list', { verify: true }, listFacts)
  assert.equal(initial.generation, 0)
  assert.equal(initial.integrityVerified, true)
  for (const sourceDirectory of ['../qgis-1', staged.sourceDirectory, 'linked']) {
    const { result } = await execute('install', { ...staged, sourceDirectory })
    assert.ok(result.isError)
    assert.equal(result.error?.info?.code, 'INVALID_PATH')
  }
  const installed = await checked('install', { ...staged, sourceDirectory: 'qgis-1' }, ['fileCount'])
  assert.equal(installed.fileCount, 1)
  const active = await checked('activate', { packId: 'qgis', selector: '1' }, ['generation', 'activePackCount'])
  assert.equal(active.generation, 1)
  assert.notEqual(active.assetSnapshotDigest, initial.assetSnapshotDigest)
  assert.ok(typeof active.assetSnapshotDigest === 'string')
  const pinned = await ctx.gisAssetRegistry.openSnapshot(active.assetSnapshotDigest)
  const resolved = await pinned.resolveRecipe('centroids')
  const listing = await checked('list', {}, listFacts)
  assert.deepEqual(listing.recipes, [{ recipeId: 'centroids', source: 'snapshot', sha256: resolved.sha256 }])
  const refused = await execute('uninstall', { packId: 'qgis' })
  assert.ok(refused.result.isError)
  assert.equal(refused.result.error?.info?.code, 'ACTIVE_PACK')
  const rolledBack = await checked('rollback', { target: 0 }, ['generation', 'activePackCount'])
  assert.equal(rolledBack.assetSnapshotDigest, initial.assetSnapshotDigest)
  assert.equal(rolledBack.generation, 2)
  await checked('activate', { packId: 'qgis', selector: '1' }, ['generation', 'activePackCount'])
  await checked('uninstall', { packId: 'qgis', forceDeactivate: true }, ['uninstallConfirmed'])
  const final = await checked('list', { verify: true }, listFacts)
  assert.equal(final.generation, 4)
  assert.deepEqual(final.packs, [])
  assert.deepEqual(await pinned.resolveRecipe('centroids'), resolved)
  const mounted = ctx.loader.resolve(`${composition}:asset-registry`)
  const fiber = mounted.fiber
  assert.ok(fiber)
  await fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
})
