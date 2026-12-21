import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { AssetRegistry, AssetRegistryError, readLibraryTemplate, type AssetPackInput, type AssetRegistryErrorCode } from '../src/index.ts'
import { parseInput } from '../src/validation.ts'

const run = promisify(execFile)
const safeSvg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"><defs><path id="a" d="M0 0"/></defs><use href="#a" fill="url(#a)"/></svg>'

function fails(code: AssetRegistryErrorCode, path?: string) {
  return (error: unknown) => error instanceof AssetRegistryError && error.code === code
    && (path === undefined || error.path === path)
}

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'gis-asset-registry-'))
  t.after(async () => {
    async function unseal(path: string): Promise<void> {
      await chmod(path, 0o700)
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isDirectory()) await unseal(join(path, item.name))
      }
    }
    await unseal(parent)
    await rm(parent, { recursive: true, force: true })
  })
  const root = join(parent, 'registry')
  return {
    root,
    registry: new AssetRegistry(root),
    input: async (packId: string, version: string, contents: Record<string, string>,
      files = Object.keys(contents)): Promise<AssetPackInput> => {
      const sourceDirectory = await mkdtemp(join(parent, 'input-'))
      for (const [path, text] of Object.entries(contents)) {
        const file = join(sourceDirectory, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, text)
      }
      return { packId, version, sourceDirectory, kind: 'symbol-pack', files }
    },
  }
}

void test('reads official templates explicitly and pins staged copies through normal activation', async (t) => {
  const { registry, input } = await fixture(t)
  const initial = await registry.getActiveSnapshot()
  const templates = await Promise.all(['a4-landscape', 'blue-points', 'map-publication', 'survey-point'].map(readLibraryTemplate))
  assert.deepEqual(await registry.getActiveSnapshot(), initial)
  for (const template of templates) {
    const { templateId, version, kind, filename, bytes, sha256 } = template
    const staged = await input(templateId, version, { [filename]: bytes.toString('utf8') })
    const pack = await registry.installPack({ ...staged, kind })
    assert.equal(pack.files[0]?.sha256, sha256)
    await registry.activatePack(templateId, version)
    await writeFile(join(staged.sourceDirectory, filename), 'changed after activation')
    bytes.fill(0)
    assert.equal(createHash('sha256').update((await readLibraryTemplate(templateId)).bytes).digest('hex'), sha256)
  }
  await registry.verifySnapshot(initial.assetSnapshotDigest)
  const active = await registry.getActiveSnapshot()
  assert.equal(active.activePacks.length, templates.length)
  await registry.verifySnapshot(active.assetSnapshotDigest)
  await assert.rejects(readLibraryTemplate('scientific'), fails('NOT_FOUND', 'scientific'))
  await assert.rejects(readLibraryTemplate('../survey-point'), fails('INVALID_SCHEMA'))
})

void test('refuses executable extensions, undeclared files, symbolic links and ambiguous paths', async (t) => {
  const { registry, input } = await fixture(t)
  for (const extension of ['py', 'JS', 'mjs', 'cjs', 'ts', 'sh', 'bash', 'bat', 'cmd', 'ps1', 'exe', 'so',
    'dylib', 'dll', 'wasm', 'jar', 'html', 'qgz']) {
    const name = `asset.${extension}`
    await assert.rejects(registry.installPack(await input('symbols', '1', { [name]: '' })), fails('UNSUPPORTED_FILE', name))
  }
  const pack = await input('symbols', '1', { 'data.json': '{}', 'hidden.js': '' }, ['data.json'])
  await assert.rejects(registry.installPack(pack), fails('UNSUPPORTED_FILE', 'hidden.js'))
  for (const path of ['../data.json', 'a/../data.json', '/tmp/data.json', 'C:/data.json',
    'a\\data.json', 'a//data.json', 'a/./data.json', 'AUX.txt']) {
    await assert.rejects(registry.installPack({ ...pack, files: [path] }), fails('INVALID_PATH'))
  }
  for (const files of [['data.json', 'Data.json'], ['a.json', 'a.json/file.json'], ['A/x.json', 'a/y.json']]) {
    await assert.rejects(registry.installPack({ ...pack, files }), fails('INVALID_PATH'))
  }
  const source = await input('symbols', '1', { 'dir/data.json': '{}' })
  const links = await input('symbols', '1', {})
  await symlink(join(source.sourceDirectory, 'dir/data.json'), join(links.sourceDirectory, 'data.json'))
  await assert.rejects(registry.installPack({ ...links, files: ['data.json'] }), fails('INVALID_PATH', 'data.json'))
  await symlink(join(source.sourceDirectory, 'dir'), join(links.sourceDirectory, 'dir'))
  await rm(join(links.sourceDirectory, 'data.json'))
  await assert.rejects(registry.installPack({ ...links, files: ['dir/data.json'] }), fails('INVALID_PATH', 'dir'))
  const rootLink = join(dirname(links.sourceDirectory), 'symlink-root')
  await symlink(source.sourceDirectory, rootLink)
  await assert.rejects(registry.installPack({ ...source, sourceDirectory: rootLink }), fails('INVALID_PATH'))
  assert.deepEqual(await registry.listPacks(), [])
})

void test('enforces strict metadata, text format and byte limits', async (t) => {
  const { registry, input } = await fixture(t)
  const valid = await input('rules', '1', { 'valid.json': '{}' })
  assert.throws(() => parseInput({ ...valid, kind: 'unknown' }), fails('INVALID_PACK'))
  await assert.rejects(registry.installPack(Object.assign({}, valid, { executable: 'unused' })), fails('INVALID_PACK'))
  await assert.rejects(registry.installPack(await input('rules', '1', { 'broken.json': '{' })), fails('INVALID_PACK'))
  await assert.rejects(registry.installPack(await input('rules', '1', { 'tag.yaml': 'value: !custom decoy' })), fails('INVALID_PACK'))
  await assert.rejects(registry.installPack(await input('rules', '1', { 'tag.qml': 'import QtQuick' })), fails('MALFORMED_XML'))
  await assert.rejects(registry.installPack(await input('rules', '1', { 'big.txt': 'a'.repeat(8 * 1024 * 1024 + 1) })),
    fails('PACK_LIMIT', 'big.txt'))
  assert.deepEqual(await registry.listPacks(), [])
})

void test('rejects active and malformed XML for every XML asset format', async (t) => {
  const { registry, input } = await fixture(t)
  const rejected = [
    '<!DOCTYPE svg SYSTEM "urn:unresolved"><svg/>',
    '<!DOCTYPE svg [<!ENTITY test "placeholder">]><svg/>',
    '<?xml-stylesheet type="text/css" href="local.css"?><svg/>',
    '<svg><script/></svg>', '<svg><foreignObject/></svg>', '<svg><iframe/></svg>',
    '<svg><object/></svg>', '<svg><embed/></svg>', '<svg><applet/></svg>',
    '<svg onload="placeholder"/>', '<svg><use href="https://example.invalid/a.svg"/></svg>',
    '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="//example.invalid/a.svg"/></svg>',
    '<svg><use href="java&#x73;cript:placeholder"/></svg>',
    '<svg><use href="vbscript:placeholder"/></svg>',
    '<svg><use href="data:text/html,placeholder"/></svg>',
    '<svg style="fill:url(https://example.invalid/a)"/>',
    '<svg style="fill:expression(placeholder)"/>',
    '<svg style="fill:u\\72l(placeholder)"/>',
    '<svg><animate attributeName="href"/></svg>',
    '<svg><style>text { fill: black }</style></svg>',
    '<svg><CssParameter>url(https://example.invalid/a)</CssParameter></svg>',
    '<svg><text><![CDATA[<script>placeholder</script>]]></text></svg>',
  ]
  for (const [i, xml] of rejected.entries()) {
    const suffix = ['svg', 'xml', 'qml', 'sld', 'qpt'][i % 5]
    const name = `unsafe.${suffix}`
    await assert.rejects(registry.installPack(await input('symbols', '1', { [name]: xml })), fails('FORBIDDEN_XML', name))
  }
  for (const xml of ['<svg><g></svg>', '<svg/><svg/>', '<svg xmlns:x="urn:test" x:a="1" x:a="2"/>', '<svg>&missing;</svg>']) {
    await assert.rejects(registry.installPack(await input('symbols', '1', { 'broken.svg': xml })), fails('MALFORMED_XML', 'broken.svg'))
  }
  const pack = await registry.installPack(await input('symbols', '1', { 'safe.svg': safeSvg, 'style.qml': '<qgis/>' }))
  assert.equal(pack.files.length, 2)
})

void test('canonical digests agree across activation order and Python, and detect disk tampering', async (t) => {
  const { registry, root, input } = await fixture(t)
  const other = new AssetRegistry(join(dirname(root), 'other'))
  const a = await input('alpha', '1', { 'a.svg': safeSvg, 'nested/z.json': '{}\n' }, ['nested/z.json', 'a.svg'])
  const b = await input('beta', '1', { 'b.txt': 'label' })
  const first = await registry.installPack(a)
  const second = await other.installPack({ ...a, files: [...a.files].reverse() })
  assert.equal(first.packDigest, second.packDigest)
  await registry.installPack(b)
  await other.installPack(b)
  await registry.activatePack('alpha', '1')
  await other.activatePack('beta', '1')
  const same = await registry.activatePack('beta', '1')
  assert.equal((await other.activatePack('alpha', '1')).assetSnapshotDigest, same.assetSnapshotDigest)
  const digest = same.assetSnapshotDigest
  const dir = join(root, 'snapshots', digest)
  const manifest = join(dir, 'snapshot.json')
  const file = join(dir, 'assets/alpha/a.svg')
  await registry.deactivatePack('alpha')
  const { stdout } = await run('/usr/bin/python3', ['-IBc', `
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
data = json.loads((root / 'snapshot.json').read_bytes())
digest = data.pop('assetSnapshotDigest')
assert hashlib.sha256((json.dumps(data, separators=(',', ':')) + '\\n').encode()).hexdigest() == digest
for pack in data['activePacks']:
    for file in pack['files']:
        raw = (root / 'assets' / pack['packId'] / file['path']).read_bytes()
        assert len(raw) == file['size'] and hashlib.sha256(raw).hexdigest() == file['sha256']
print(digest)
`, dir])
  assert.equal(stdout.trim(), digest)
  assert.equal((await stat(file)).mode & 0o777, 0o400)
  assert.equal((await stat(dir)).mode & 0o777, 0o500)
  assert.equal((await registry.verifySnapshot(digest)).assetSnapshotDigest, digest)
  assert.equal(first.files[0]?.sha256, createHash('sha256').update(safeSvg).digest('hex'))
  await chmod(file, 0o600)
  await writeFile(file, safeSvg.replace('M0 0', 'M2 2'))
  await assert.rejects(registry.verifySnapshot(digest), fails('INTEGRITY_ERROR', 'a.svg'))
  await writeFile(file, safeSvg)
  await chmod(manifest, 0o600)
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('"version":"1"', '"version":"9"'))
  await assert.rejects(registry.verifySnapshot(digest), fails('INTEGRITY_ERROR'))
  assert.equal((await registry.verifySnapshot()).activePacks[0]?.packId, 'beta')
})

void test('install, activate, upgrade, rollback, and uninstall retain immutable history', async (t) => {
  const { registry, root, input } = await fixture(t)
  const first = await input('symbols', '1.0', { 'a.txt': 'one' })
  const next = await input('symbols', '2.0', { 'a.txt': 'two' })
  const empty = await registry.getActiveSnapshot()
  const one = await registry.installPack(first)
  assert.deepEqual(await registry.installPack(first), one)
  await assert.rejects(registry.installPack(await input('symbols', '1.0', { 'a.txt': 'other' })), fails('VERSION_CONFLICT'))
  const v1 = await registry.activatePack('symbols', one.packDigest)
  assert.equal(v1.generation, 1)
  assert.equal(v1.previousSnapshotDigest, empty.assetSnapshotDigest)
  assert.deepEqual(await registry.activatePack('symbols', '1.0'), v1)
  const two = await registry.installPack(next)
  const v2 = await registry.activatePack('symbols', '2.0')
  assert.equal(v2.generation, 2)
  assert.equal(v2.previousSnapshotDigest, v1.assetSnapshotDigest)
  await assert.rejects(registry.uninstallPack('symbols', '2.0'), fails('ACTIVE_PACK'))
  assert.deepEqual(await registry.getActiveSnapshot(), v2)
  await assert.rejects(registry.activatePack('symbols', one.packDigest, v1.assetSnapshotDigest), fails('ASSET_SNAPSHOT_DRIFT'))
  await assert.rejects(registry.rollback(1, v1.assetSnapshotDigest), fails('ASSET_SNAPSHOT_DRIFT'))
  await assert.rejects(registry.rollback(undefined, v2.assetSnapshotDigest), fails('INVALID_PACK'))
  assert.deepEqual(await registry.getActiveSnapshot(), v2)
  const rolled = await registry.rollback(1, v2.assetSnapshotDigest)
  assert.equal(rolled.generation, 3)
  assert.equal(rolled.assetSnapshotDigest, v1.assetSnapshotDigest)
  const history = join(root, 'history')
  const before = new Map(await Promise.all((await readdir(history)).map(async name =>
    [name, await readFile(join(history, name), 'utf8')] as const)))
  await registry.uninstallPack('symbols', two.packDigest)
  assert.deepEqual(await readdir(join(root, 'packs', 'symbols')), [`1.0-${one.packDigest}`])
  assert.equal((await registry.verifySnapshot(v2.assetSnapshotDigest)).activePacks[0]?.packDigest, two.packDigest)
  const restored = await registry.rollback(2)
  assert.equal(restored.generation, 4)
  assert.equal(restored.assetSnapshotDigest, v2.assetSnapshotDigest)
  assert.deepEqual((await registry.listPacks()).map(({ version, installed, active }) => ({ version, installed, active })), [
    { version: '1.0', installed: true, active: false }, { version: '2.0', installed: false, active: true },
  ])
  await assert.rejects(registry.uninstallPack('symbols'), fails('ACTIVE_PACK'))
  await registry.uninstallPack('symbols', undefined, { forceDeactivate: true })
  assert.deepEqual(await registry.listPacks(), [])
  const deactivated = await registry.getActiveSnapshot()
  assert.equal(deactivated.generation, 5)
  assert.equal(deactivated.assetSnapshotDigest, empty.assetSnapshotDigest)
  assert.equal(deactivated.previousSnapshotDigest, v2.assetSnapshotDigest)
  for (const [name, bytes] of before) assert.equal(await readFile(join(history, name), 'utf8'), bytes)
  assert.equal((await registry.rollback(v1.assetSnapshotDigest)).generation, 6)
  assert.equal((await registry.verifySnapshot()).activePacks[0]?.packDigest, one.packDigest)
})

void test('concurrent requests and independent processes publish one serial generation chain', async (t) => {
  const { registry, root, input } = await fixture(t)
  const ids = ['alpha', 'beta', 'gamma', 'delta']
  const packs = await Promise.all(ids.map(id => input(id, '1', { 'data.json': '{}' })))
  await Promise.all(packs.map(pack => registry.installPack(pack)))
  const url = new URL('../src/index.ts', import.meta.url).href
  const activate = (id: string) => run(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', `
    const { AssetRegistry } = await import(process.argv[1])
    const result = await new AssetRegistry(process.argv[2]).activatePack(process.argv[3], '1')
    console.log(result.generation)
  `, url, root, id], { timeout: 15_000 }).then(({ stdout }) => Number(stdout.trim()))
  const generations = await Promise.all([activate('alpha'), activate('beta'),
    registry.activatePack('gamma', '1').then(value => value.generation),
    registry.activatePack('delta', '1').then(value => value.generation)])
  assert.deepEqual(generations.sort(), [1, 2, 3, 4])
  const active = await new AssetRegistry(root).getActiveSnapshot()
  assert.equal(active.generation, 4)
  assert.deepEqual(active.activePacks.map(pack => pack.packId), ids.sort())
  assert.equal((await registry.verifySnapshot()).assetSnapshotDigest, active.assetSnapshotDigest)
})
