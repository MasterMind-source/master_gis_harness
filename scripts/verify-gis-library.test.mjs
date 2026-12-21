import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { verifyGisLibrary } from './verify-gis-library.ts'

const library = fileURLToPath(new URL('../lib/', import.meta.url))

test('indexes the shipped extensions, scientific codec, signed recipes and data templates', async () => {
  await verifyGisLibrary(library)
  const { assets } = JSON.parse(await readFile(join(library, 'index.json'), 'utf8'))
  assert.equal(assets.filter(entry => entry.kind === 'extension').length, 7)
  assert.deepEqual(assets.find(entry => entry.id === 'scientific').files.map(file => file.path.split('/').at(-1)), [
    'scientific-decode.py', 'scientific_cog.py', 'scientific_geoparquet.py', 'scientific_grid.py', 'scientific_source.py',
  ])
  assert.equal(assets.find(entry => entry.kind === 'qgis-recipes').recipeCount, 36)
  assert.deepEqual(assets.filter(entry => entry.kind === 'template').map(entry => entry.files[0].path.split('.').at(-1)).sort(),
    ['json', 'qml', 'qpt', 'svg'])
})

async function fixture(t, path = 'assets/mark.svg', content = '<svg/>', packKind = 'symbol-pack') {
  const root = await mkdtemp(join(tmpdir(), 'gis-library-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, path), content)
  const file = { path, sha256: createHash('sha256').update(content).digest('hex'), size: Buffer.byteLength(content) }
  const entry = { id: 'mark', kind: 'template', version: '1', packKind, files: [file] }
  async function writeIndex(assets = [entry]) {
    await writeFile(join(root, 'index.json'), JSON.stringify({ schemaVersion: 1, assets, domains: [{ id: 'example' }] }))
  }
  await writeIndex()
  return { root, file, entry, writeIndex }
}

test('rejects unindexed files and missing or changed bytes', async (t) => {
  const { root } = await fixture(t)
  await verifyGisLibrary(root)
  const extra = join(root, 'assets', 'extra.svg')
  await writeFile(extra, '<svg/>')
  await assert.rejects(verifyGisLibrary(root), /Unindexed.*extra\.svg/)
  await rm(extra)
  const indexed = join(root, 'assets', 'mark.svg')
  await writeFile(indexed, '<xml/>')
  await assert.rejects(verifyGisLibrary(root), /Indexed bytes differ/)
  await rm(indexed)
  await assert.rejects(verifyGisLibrary(root), /Missing indexed library file/)
})

test('rejects duplicate IDs, traversal, and symlinks', async (t) => {
  const { root, entry, file, writeIndex } = await fixture(t)
  await writeIndex([entry, entry])
  await assert.rejects(verifyGisLibrary(root), /Duplicate library ID/)
  await writeIndex([{ ...entry, files: [{ ...file, path: 'assets/../mark.svg' }] }])
  await assert.rejects(verifyGisLibrary(root), /Invalid library template path/)
  await writeIndex()
  await symlink('mark.svg', join(root, 'assets', 'link.svg'))
  await assert.rejects(verifyGisLibrary(root), /Expected a regular library file/)
})

test('rejects script extensions, active XML, and executable permissions despite matching digests', async (t) => {
  const script = await fixture(t, 'assets/mark.py', 'print(1)')
  await assert.rejects(verifyGisLibrary(script.root), /format does not match/)
  const xml = await fixture(t, 'assets/mark.svg', '<svg><script/></svg>')
  await assert.rejects(verifyGisLibrary(xml.root), { code: 'FORBIDDEN_XML' })
  const qgis = await fixture(t, 'assets/mark.qml', '<qgis><pythonCode>placeholder</pythonCode></qgis>', 'template')
  await assert.rejects(verifyGisLibrary(qgis.root), /Unsupported active QGIS content/)
  const rule = await fixture(t, 'assets/mark.json', '{"script":"placeholder"}', 'rule-pack')
  await assert.rejects(verifyGisLibrary(rule.root), /Invalid rule template/)
  if (process.platform !== 'win32') {
    const executable = await fixture(t)
    await chmod(join(executable.root, 'assets', 'mark.svg'), 0o755)
    await assert.rejects(verifyGisLibrary(executable.root), /Executable template/)
  }
})

test('a self-consistent replacement recipe key and signature cannot authorize the catalog', async t => {
  const { root, writeIndex } = await fixture(t)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const sha = bytes => createHash('sha256').update(bytes).digest('hex')
  const catalog = Buffer.from('{"example":{}}')
  const signature = sign(null, catalog, privateKey).toString('hex')
  const files = []
  await mkdir(join(root, 'qgis/recipes'), { recursive: true })
  for (const [path, bytes] of [
    ['qgis/recipes/processing-recipes.json', catalog],
    ['qgis/recipes/processing-recipes.signature.json', Buffer.from(JSON.stringify({ algorithm: 'Ed25519', signature }))],
  ]) {
    await writeFile(join(root, path), bytes)
    files.push({ path, size: bytes.length, sha256: sha(bytes) })
  }
  await writeIndex([{ id: 'example', kind: 'qgis-recipes', recipeCount: 1, files, signingKey: {
    algorithm: 'Ed25519', publicKeySpkiBase64: spki.toString('base64'), fingerprintSha256: sha(spki),
  } }])
  await assert.rejects(verifyGisLibrary(root), /Untrusted recipe signing key/)
})
