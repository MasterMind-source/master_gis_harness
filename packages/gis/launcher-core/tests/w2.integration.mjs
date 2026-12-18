/** Explicit offline integration with the W2 signed set and a prebuilt GIS checkout. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { launcher } from '../src/index.ts'
import { compose } from '../src/packs.ts'

const directory = process.env.GIS_TEST_PACKS
const checkout = process.env.GIS_TEST_CHECKOUT
const release = { directory, checkout, publicKey: join(directory, 'sha256.json.test.pub') }
const choices = ['gis-pack-vector-data', 'gis-pack-cartography']
const dev = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis-w2-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('W2 signed multi-selection matches the reviewed scenario and flagship has no developer path', () => {
  const first = compose(release, choices, false)
  assert.match(first.patch, /gis-vector-geometry/)
  assert.match(first.patch, /gis-map-production/)
  assert.deepEqual(first, compose(release, ['gis-pack-scenario-parcel-map'], false))
  assert.doesNotMatch(compose(release, [flagship], true).patch, /gis-agent-plugin-creation|authoring: true/)
  assert.throws(() => compose(release, [flagship, dev], true), /GRANT_REQUIRED/)
  assert.throws(() => compose(release, [dev], false), /GRANT_REQUIRED/)
  assert.match(compose(release, [dev], true).patch, /authoring: true/)
})

test('bad signature, archive tamper and a validly re-signed but inconsistent nested SBOM all fail', t => {
  const copy = temp(t)
  cpSync(directory, copy, { recursive: true })
  const source = { ...release, directory: copy }
  const index = join(copy, 'sha256.json')
  const signature = readFileSync(index + '.sig')
  writeFileSync(index + '.sig', Buffer.alloc(64))
  assert.throws(() => compose(source, choices, false), /SIGNATURE_INVALID/)
  writeFileSync(index + '.sig', signature)
  const archive = join(copy, dev + '.dspack')
  execFileSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-c', `
import io, json, tarfile, sys
with tarfile.open(sys.argv[1]) as tar:
    rows = [(entry, tar.extractfile(entry).read()) for entry in tar]
with tarfile.open(sys.argv[1], 'w', format=tarfile.USTAR_FORMAT) as tar:
    for entry, content in rows:
        if entry.name == 'manifest.json':
            data = json.loads(content)
            data['packages'][0]['sha256'] = '0'*64
            content = (json.dumps(data, sort_keys=True, separators=(',',':')) + chr(10)).encode()
            entry.size = len(content)
        tar.addfile(entry, io.BytesIO(content))
`, archive])
  assert.throws(() => compose(source, choices, false), /HASH_INVALID/)
  const sums = JSON.parse(readFileSync(index))
  sums[dev] = createHash('sha256').update(readFileSync(archive)).digest('hex')
  writeFileSync(index, JSON.stringify(sums) + '\n')
  const pair = generateKeyPairSync('ed25519')
  writeFileSync(index + '.sig', sign(null, readFileSync(index), pair.privateKey))
  writeFileSync(index + '.pub', pair.publicKey.export({ type: 'spki', format: 'pem' }))
  assert.throws(() => compose({ ...source, publicKey: index + '.pub' }, choices, false), /SBOM/)
})

test('real DSH gis-core boots on a random loopback port and stops with no live listener, socket or lock', async t => {
  const root = temp(t)
  writeFileSync(join(root, 'policy.json'), JSON.stringify({ ...release,
    rates: { 'deepseek-flash': { context: 1048576, input: 1, output: 2 } } }))
  const app = await launcher(root)
  const id = 'local'
  try {
    await app.dispatch({ action: 'create', id, mode: 'native', packs: choices })
    const ready = await app.dispatch({ action: 'start', id })
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/u.test(ready.url) && ready.token.length > 16)
    await assert.rejects(app.dispatch({ action: 'delete', id }), /INSTANCE_BUSY/)
    const rejected = await app.messages(id, 'bad', '{}', AbortSignal.timeout(3000))
    assert.deepEqual(await rejected.json(), { error: 'INVALID_MESSAGE' })
    assert.equal((await app.dispatch({ action: 'usage' })).requests, 0)
    await app.dispatch({ action: 'stop', id })
    await assert.rejects(fetch(ready.url, { signal: AbortSignal.timeout(1000) }))
    const logs = join(root, 'instances', id, 'logs')
    const log = readFileSync(join(logs, readdirSync(logs)[0]), 'utf8')
    assert.ok(!log.includes(ready.token))
    assert.deepEqual(JSON.parse(log).events, ['starting', 'ready', 'stopped'])
    assert.equal(JSON.parse(log).exit, 0)
  } finally { await app.close() }
  assert.deepEqual(readdirSync(root, { recursive: true }).filter(path => /\.(sock|lock)$|-(wal|shm)$/u.test(path)), [])
})
