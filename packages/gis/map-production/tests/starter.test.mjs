/** Built starter assets, exclusive workspace publication and the signed release inventory. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixture, run, signer } from '../../launcher-core/tests/release-fixture.mjs'
import { generateStarterDataset } from '../generate-starter.mjs'
import { copyStarterDataset } from '../lib/copy-starter.js'

const built = fileURLToPath(new URL('../lib/starter/', import.meta.url))
const files = ['dem-style.json', 'dem.tif', 'entrances.gpkg', 'flood.gpkg']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function scratch(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'parcel-starter-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('starter build publishes exactly four deterministic files under 1.5 MiB', t => {
  const root = scratch(t)
  const first = join(root, 'first')
  const second = join(root, 'second')
  generateStarterDataset(first)
  generateStarterDataset(second)
  assert.deepEqual(readdirSync(built).sort(), files)
  let size = 0
  for (const name of files) {
    const bytes = readFileSync(join(built, name))
    size += bytes.length
    assert.deepEqual(bytes, readFileSync(join(first, name)), name)
    assert.deepEqual(bytes, readFileSync(join(second, name)), name)
  }
  assert.ok(size > 0 && size < 1.5 * 2 ** 20, `${size} bytes`)
  t.diagnostic(`Starter dataset: ${size} bytes`)
})

test('starter copy refuses existing files, directories, links and traversal', t => {
  const root = scratch(t)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const destination = copyStarterDataset(workspace)
  assert.equal(destination, join(workspace, 'parcel-map-starter'))
  for (const file of files) assert.deepEqual(readFileSync(join(destination, file)), readFileSync(join(built, file)))
  assert.throws(() => copyStarterDataset(workspace), { code: 'EEXIST' })
  mkdirSync(join(workspace, 'empty'))
  assert.throws(() => copyStarterDataset(workspace, 'empty'), { code: 'EEXIST' })
  assert.deepEqual(readdirSync(join(workspace, 'empty')), [])
  writeFileSync(join(workspace, 'existing'), 'keep')
  assert.throws(() => copyStarterDataset(workspace, 'existing'), { code: 'EEXIST' })
  assert.equal(readFileSync(join(workspace, 'existing'), 'utf8'), 'keep')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(workspace, 'linked'), 'junction')
  assert.throws(() => copyStarterDataset(workspace, 'linked'), { code: 'EEXIST' })
  assert.throws(() => copyStarterDataset(join(workspace, 'linked')), { code: 'PATH_DENIED' })
  for (const invalid of [outside, '../escaped', 'linked/escape', 'linked\\escape', '.', '..']) {
    assert.throws(() => copyStarterDataset(workspace, invalid), { code: 'PATH_DENIED' })
  }
  assert.deepEqual(readdirSync(outside), [])
  assert.ok(!existsSync(join(root, 'escaped')))
})

test('the cartography pack stages, signs and installs the generated assets and copy helper', async t => {
  const { root, checkout, store } = fixture(t)
  const archives = join(root, 'archives')
  const pack = 'gis-pack-cartography-pro'
  const archive = pack + '.dspack'
  const index = join(archives, 'sha256.json')
  writeFileSync(join(archives, archive), 'archive')
  writeFileSync(index, JSON.stringify({ ...JSON.parse(readFileSync(index)), [pack]: digest('archive') }))
  cpSync(new URL(`../../bundle-manifest/packs/${pack}.pack.json`, import.meta.url),
    join(checkout, 'packages/gis/bundle-manifest/packs', pack + '.pack.json'))
  const relative = 'packages/gis/map-production'
  const pkg = join(checkout, relative)
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  const { name, files: published } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, files: published, type: 'module' }))
  cpSync(built, join(pkg, 'lib/starter'), { recursive: true })
  cpSync(new URL('../lib/copy-starter.js', import.meta.url), join(pkg, 'lib/copy-starter.js'))

  const staged = join(root, 'signed-starter')
  run(signer, 'stage', checkout, archives, staged)
  run(signer, 'test-sign', staged)
  const manifest = join(staged, 'gis-release-manifest.v2.json')
  assert.equal(run(signer, 'test-verify', staged), digest(readFileSync(manifest)))
  const inventory = JSON.parse(readFileSync(manifest)).files
  const base = `runtime/${relative}/lib`
  for (const name of files) assert.equal(inventory[`${base}/starter/${name}`], digest(readFileSync(join(built, name))))
  const copy = `${base}/copy-starter.js`
  assert.equal(inventory[copy], digest(readFileSync(join(staged, copy))))

  const installed = run(signer, 'test-install', staged, store)
  const { copyStarterDataset: copyInstalled } = await import(pathToFileURL(join(installed, copy)).href)
  const destination = copyInstalled(root)
  assert.equal(digest(readFileSync(join(destination, 'dem.tif'))), inventory[`${base}/starter/dem.tif`])
  writeFileSync(join(staged, base, 'starter/dem.tif'), 'tampered')
  assert.throws(() => run(signer, 'test-verify', staged), /HASH_INVALID/u)
})
