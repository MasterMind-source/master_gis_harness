import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AssetRegistry } from '../../asset-registry/src/registry.ts'
import { AssetSnapshotResolver } from '../../asset-registry/src/resolver.ts'
import { removeTree } from '../../asset-registry/src/storage.ts'
import { packIndex, snapshotIndex } from '../../asset-registry/src/schema.ts'
import type { AssetSnapshot } from '../../asset-registry/src/types.ts'
import { emptySnapshot, resolveSymbolPin, selectSvgSymbols, symbolSha256 } from '../src/symbols.ts'

const svg = (r: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle r="${r}"/></svg>`
const worker = fileURLToPath(new URL('../src/symbol_worker.py', import.meta.url))
const profile = fileURLToPath(new URL('../src/backend-profile.json', import.meta.url))
const python = process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3'

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'gis-symbol-test-'))
  t.after(() => removeTree(root))
  return root
}

async function workerRead(t: TestContext, snapshot: AssetSnapshot, digest: string,
  symbols: string[], inputBytes: Record<string, string> = {}) {
  const root = await temp(t)
  const out = join(root, 'output')
  await mkdir(out)
  await writeFile(join(root, 'snapshot.json'), JSON.stringify(snapshot) + '\n')
  await writeFile(join(root, 'request.json'), JSON.stringify({ assetSnapshotDigest: digest, symbols: [...symbols].sort() }))
  for (const [file, bytes] of Object.entries(inputBytes)) await writeFile(join(root, file), bytes)
  const stdout = execFileSync(python, ['-IBc', `
import json, runpy, sys
from pathlib import Path
worker, profile, root = (Path(path) for path in sys.argv[1:])
module = runpy.run_path(str(worker))
try:
    result = module["prepare_symbols"](json.loads((root / "request.json").read_bytes()),
        json.loads(profile.read_bytes()), root, root / "output")
except module["SymbolError"] as error:
    result = dict(status="error", code=str(error))
print(json.dumps(result))
`, worker, profile, root], { encoding: 'utf8', timeout: 5000 })
  const result: unknown = JSON.parse(stdout)
  return { result, out }
}

void test('active packs override defaults by pack ID, qualification selects exact packs and old pins survive hot-plug', async (t) => {
  const root = await temp(t)
  const registry = new AssetRegistry(join(root, 'registry'))
  const entries = [['zulu', svg(3)], ['alpha', svg(2)]] as const
  let pinned = await registry.getActiveSnapshot()
  for (const [packId, bytes] of entries) {
    const sourceDirectory = join(root, packId)
    await mkdir(join(sourceDirectory, 'nested'), { recursive: true })
    await writeFile(join(sourceDirectory, 'point.svg'), bytes)
    await writeFile(join(sourceDirectory, 'nested', 'marker.SVG'), bytes)
    const pack = await registry.installPack({ packId, version: '1', kind: 'symbol-pack', sourceDirectory,
      files: ['point.svg', 'nested/marker.SVG'] })
    pinned = await registry.activatePack(packId, pack.packDigest)
  }
  const resolver = await AssetSnapshotResolver.open(join(root, 'registry'), pinned.assetSnapshotDigest)
  const snapshot = await registry.verifySnapshot(resolver.assetSnapshotDigest)
  const ids = ['zulu:point', 'point', '@builtin:point', 'line', 'nested/marker']
  const rows = selectSvgSymbols(snapshot, ids)!
  assert.deepEqual(rows.map(r => [r.id, r.packId]), [
    ['@builtin:point', null], ['line', null], ['nested/marker', 'alpha'], ['point', 'alpha'], ['zulu:point', 'zulu'],
  ])
  assert.equal(rows[3]?.sha256, symbolSha256(svg(2)))
  assert.equal(selectSvgSymbols(snapshot, ['missing']), undefined)
  const { result, out } = await workerRead(t, snapshot, pinned.assetSnapshotDigest, ids,
    { 'symbol-2.svg': svg(2), 'symbol-3.svg': svg(2), 'symbol-4.svg': svg(3) })
  assert.deepEqual(result, { status: 'ok', matched: 5, assetSnapshotDigest: pinned.assetSnapshotDigest })
  const readback: unknown = JSON.parse(await readFile(join(out, 'records.json'), 'utf8'))
  assert.deepEqual(readback, { assetSnapshotDigest: pinned.assetSnapshotDigest, rows })
  assert.equal(await readFile(join(out, 'symbol-4.svg'), 'utf8'), svg(3))
  await registry.deactivatePack('alpha')
  assert.equal(selectSvgSymbols(await registry.getActiveSnapshot(), ['point'])?.[0]?.packId, 'zulu')
  assert.equal(selectSvgSymbols(await registry.verifySnapshot(resolver.assetSnapshotDigest), ['point'])?.[0]?.packId, 'alpha')
})

void test('host validates a workflow pin and worker refuses manifest and payload drift before publishing', async (t) => {
  const digest = emptySnapshot.assetSnapshotDigest
  assert.equal(resolveSymbolPin('bad', undefined), undefined)
  assert.equal(resolveSymbolPin(digest, { assetSnapshotDigest: 'a'.repeat(64) }), undefined)
  assert.deepEqual(resolveSymbolPin(undefined, { assetSnapshotDigest: digest }), { pin: digest, builtinOnly: false })
  assert.deepEqual(resolveSymbolPin(undefined, { assetSnapshotDigest: 'none' }), { pin: digest, builtinOnly: true })
  const indexMismatch = await workerRead(t, emptySnapshot, 'a'.repeat(64), ['point'])
  assert.deepEqual(indexMismatch.result, { status: 'error', code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(await readdir(indexMismatch.out), [])

  const data = svg(3)
  const pack = packIndex('alpha', '1', 'symbol-pack', [{ path: 'point.svg', sha256: symbolSha256(data), size: Buffer.byteLength(data) }])
  const index = snapshotIndex([pack])
  const bytesMismatch = await workerRead(t, index, index.assetSnapshotDigest, ['point'], { 'symbol-0.svg': svg(4) })
  assert.deepEqual(bytesMismatch.result, { status: 'error', code: 'ASSET_SNAPSHOT_DRIFT' })
  assert.deepEqual(await readdir(bytesMismatch.out), [])
})

void test('the registry rejects active XML and the worker independently rejects unsafe exact-hash SVGs', async (t) => {
  const root = await temp(t)
  const registry = new AssetRegistry(join(root, 'registry'))
  const sourceDirectory = join(root, 'pack')
  await mkdir(sourceDirectory)
  for (const payload of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
    '<!DOCTYPE svg SYSTEM "urn:test"><svg/>',
    '<svg onload="sample"><circle r="3"/></svg>',
    '<svg><path fill="url(urn:test)" d="M1 1"/></svg>',
    '<svg><path></svg>',
  ]) {
    const file = { path: 'point.svg', sha256: symbolSha256(payload), size: Buffer.byteLength(payload) }
    await writeFile(join(sourceDirectory, file.path), payload)
    await assert.rejects(registry.installPack({ packId: 'alpha', version: '1', kind: 'symbol-pack',
      sourceDirectory, files: [file.path] }), { code: /FORBIDDEN_XML|MALFORMED_XML/ })
    const snapshot = snapshotIndex([packIndex('alpha', '1', 'symbol-pack', [file])])
    const { result, out } = await workerRead(t, snapshot, snapshot.assetSnapshotDigest, ['point'], { 'symbol-0.svg': payload })
    assert.deepEqual(result, { status: 'error', code: 'UNSAFE_SVG' })
    assert.deepEqual(await readdir(out), [])
  }
})
