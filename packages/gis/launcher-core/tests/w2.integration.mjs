/** Offline integration with a prebuilt GIS checkout and clean balanced archives. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { run, signer } from './release-fixture.mjs'

const checkout = resolve(process.env.GIS_TEST_CHECKOUT ?? fileURLToPath(new URL('../../../..', import.meta.url)))
const domain = 'dev-test'
const manifest = 'gis-release-manifest.v2.json'
const choices = ['gis-pack-vector-data', 'gis-pack-cartography']
const dev = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'
let scratch, tool, source, store, release, digest, compose, testLauncher, launcher

after(() => {
  if (!scratch) return
  // Installed directories are frozen. Open only their directory permissions for removal.
  function unlock(dir) {
    chmodSync(dir, 0o700)
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (child.isDirectory()) unlock(join(dir, child.name))
    }
  }
  unlock(scratch)
  rmSync(scratch, { recursive: true })
})

before(async () => {
  assert.ok(process.env.GIS_TEST_PACKS, 'Set GIS_TEST_PACKS to clean balanced archives')
  scratch = mkdtempSync(join(tmpdir(), 'gis-w2-release-'))
  const trusted = join(scratch, 'trusted')
  source = join(scratch, 'source')
  store = join(scratch, 'store')
  run(signer, 'test-build', trusted)
  tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  run(tool, 'stage', checkout, resolve(process.env.GIS_TEST_PACKS), source, '--include-dev')
  run(tool, 'test-sign', source)
  digest = run(tool, 'test-verify', source)
  release = { directory: run(tool, 'test-install', source, store) }
  const entry = join(trusted, 'packages/gis/launcher-core/src')
  const packs = await import(pathToFileURL(join(entry, 'packs.ts')).href)
  const launchers = await import(pathToFileURL(join(entry, 'test-launcher.ts')).href)
  compose = packs.compose
  testLauncher = launchers.testLauncher
  launcher = launchers.launcher
})

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis-w2-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('W2 signed multi-selection matches the reviewed scenario and flagship has no developer path', () => {
  const signed = JSON.parse(readFileSync(join(release.directory, manifest)))
  const publicKey = 'MCowBQYDK2VwAyEAj//dWlRcPzxt2z5xEUS4ZtO+8SxqL9PXHfjKUuWtjJ8='
  assert.equal(signed.trustDomain, domain)
  assert.equal(signed.keyId, createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex'))
  assert.throws(() => run(tool, 'verify', source), /SIGNATURE_INVALID/)
  assert.throws(() => compose(release, choices, false), /SIGNATURE_INVALID/)
  assert.throws(() => compose({ ...release, publicKey }, choices, false, domain), /CHECK_RELEASE_PATHS/)
  const first = compose(release, choices, false, domain)
  assert.equal(first.digest, digest)
  assert.match(first.patch, /gis-vector-geometry/)
  assert.match(first.patch, /gis-map-production/)
  assert.deepEqual(first, compose(release, ['gis-pack-scenario-parcel-map'], false, domain))
  const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar' })])
  const rows = load(compose(release, [flagship], true, domain).patch, { schema })
  const entries = rows.find(row => row.id === 'gis-plugin-activation').config.entries
  const developer = entries.find(entry => entry.id === 'gis-agent-plugin-creation')
  assert.deepEqual(developer, { id: 'gis-agent-plugin-creation', binding: null, requires: [], optional: [], readiness: 'unknown' })
  assert.doesNotMatch(JSON.stringify(rows, (_, value) => value === developer ? undefined : value),
    /gis-agent-plugin-creation|gis-geoai-lab|"authoring":true|hasSeparateAuthorization/)
  assert.throws(() => compose(release, [flagship, dev], true, domain), /GRANT_REQUIRED/)
  assert.throws(() => compose(release, [dev], false, domain), /GRANT_REQUIRED/)
  assert.match(compose(release, [dev], true, domain).patch, /authoring: true/)
})

test('bad signature, archive tamper and a validly re-signed but inconsistent nested SBOM all fail', () => {
  const file = join(source, manifest)
  const sig = file + '.sig'
  const signature = readFileSync(sig)
  writeFileSync(sig, Buffer.alloc(64))
  assert.throws(() => run(tool, 'test-verify', source), /SIGNATURE_INVALID/)
  writeFileSync(sig, signature)
  const index = join(source, 'balanced', 'sha256.json')
  const archive = join(source, 'balanced', dev + '.dspack')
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
  assert.throws(() => run(tool, 'test-verify', source), /HASH_INVALID/)
  const sums = JSON.parse(readFileSync(index))
  sums[dev] = createHash('sha256').update(readFileSync(archive)).digest('hex')
  writeFileSync(index, JSON.stringify(sums) + '\n')
  rmSync(file)
  rmSync(sig)
  run(tool, 'test-sign', source)
  assert.notEqual(run(tool, 'test-verify', source), digest)
  assert.throws(() => run(tool, 'test-install', source, store), /CHECK_SBOM_AND_COMPILER/)
  assert.deepEqual(readdirSync(store), [digest])
})

test('real DSH gis-core boots on a random loopback port and stops with no live listener, socket or lock', async t => {
  const root = temp(t)
  writeFileSync(join(root, 'policy.json'), JSON.stringify({ ...release,
    rates: { 'deepseek-flash': { context: 1048576, input: 1, output: 2 } } }))
  const normal = await launcher(root)
  try {
    await assert.rejects(normal.dispatch({ action: 'list' }), /SIGNATURE_INVALID/)
  } finally { await normal.close() }
  const app = await testLauncher(root, false, {
    credential: async () => 'fixture',
    transport: async () => assert.fail('Offline startup must not contact a provider'),
  })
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
