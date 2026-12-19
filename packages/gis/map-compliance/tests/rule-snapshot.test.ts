/** Select a pinned rule pack across active registry generations. */
import { AssetRegistry } from '@deepseek-ai/dsh-gis-asset-registry'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pinRules } from '../src/rule-snapshot.ts'

async function unseal(directory: string) {
  await chmod(directory, 0o700)
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await unseal(join(directory, entry.name))
  }
}

void test('uses the requested immutable rule bytes across hot activation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gis-rule-pack-'))
  t.after(async () => {
    await unseal(root)
    await rm(root, { force: true, recursive: true })
  })
  const sourceDirectory = join(root, 'source')
  await mkdir(sourceDirectory)
  const registry = new AssetRegistry(join(root, 'registry'))
  const selector = { packId: 'survey', file: 'map.json' }
  const update = async (version: string, width: number) => {
    await writeFile(join(sourceDirectory, selector.file), JSON.stringify({ schemaVersion: 1, ruleSetId: 'survey', rules: [
      { id: 'size', category: 'technical', type: 'png_dimensions', expected: { width, height: 1 } },
    ] }))
    await registry.installPack({ packId: selector.packId, version, kind: 'rule-pack', sourceDirectory, files: [selector.file] })
    return (await registry.activatePack(selector.packId, version)).assetSnapshotDigest
  }

  const first = await update('1', 2)
  const second = await update('2', 3)
  assert.notEqual(first, second)
  const old = await pinRules(join(root, 'registry'), selector, first, 65536)
  const current = await pinRules(join(root, 'registry'), selector, second, 65536)
  assert.equal(old.pin.assetSnapshotDigest, first)
  assert.equal(current.pin.assetSnapshotDigest, second)
  assert.notEqual(old.pin.sha256, current.pin.sha256)
  assert.match(old.bytes.toString(), /"width":2/u)
  assert.match(current.bytes.toString(), /"width":3/u)
  await assert.rejects(pinRules(join(root, 'registry'), selector, 'f'.repeat(64), 65536), { code: 'ASSET_SNAPSHOT_DRIFT' })
})
