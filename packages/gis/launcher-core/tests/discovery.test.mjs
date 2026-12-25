/** Signed discovery and launch checks using real installed versions and an isolated host policy. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { discoverReleases, inspectRelease, installRelease, testLauncher, trustedPython } from '../src/index.ts'
import { windowsCredential } from '../src/credentials.ts'
import { doctor } from '../src/doctor.ts'
import { packOptions } from '../src/packs.ts'
import { fixture, run, signer } from './release-fixture.mjs'

const domain = 'dev-test'
const policy = { rates: { flash: { context: 1, input: 1, output: 1 } } }
const provider = { credential: async () => 'fixture', transport: async () => assert.fail('offline only') }

function environment(t, changes) {
  for (const [name, value] of Object.entries(changes)) {
    const original = process.env[name]
    t.after(() => {
      if (original === undefined) delete process.env[name]
      else process.env[name] = original
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function releases(t) {
  const { root, source } = fixture(t)
  const resources = join(root, 'resources')
  const sibling = join(root, 'sibling')
  const systemData = join(root, 'data')
  function publish(base, version) {
    writeFileSync(join(source, 'runtime/package.json'), JSON.stringify({ type: 'module', version }))
    run(signer, 'test-sign', source)
    const directory = installRelease(source, join(base, 'releases'), domain)
    rmSync(join(source, 'gis-release-manifest.v2.json'))
    rmSync(join(source, 'gis-release-manifest.v2.json.sig'))
    return { directory, digest: basename(directory), version }
  }
  const first = publish(resources, '1.0.0')
  const second = publish(sibling, '9.0.0')
  const third = publish(systemData, '2.0.0-rc.1')
  return { root, locations: { resources, sibling, systemData }, first, second, third }
}

test('verified candidates follow source priority, ignore invalid automatic entries and reject explicit overrides exclusively', t => {
  const { locations, first, second, third } = releases(t)
  const missing = join(locations.resources, 'releases', 'a'.repeat(64))
  mkdirSync(missing)
  assert.deepEqual(discoverReleases(locations, domain), [
    { ...first, source: 'resources' }, { ...second, source: 'sibling' }, { ...third, source: 'systemData' },
  ])
  assert.deepEqual(discoverReleases(locations), [])
  const env = { ...locations, environment: second.directory }
  assert.deepEqual(discoverReleases(env, domain), [{ ...second, source: 'environment' }])
  assert.deepEqual(discoverReleases({ ...env, directory: third.directory }, domain), [{ ...third, source: 'directory' }])
  for (const invalid of ['', 'relative', missing, join(missing, 'absent')]) {
    assert.throws(() => discoverReleases({ ...env, directory: invalid }, domain), { code: 'CHECK_RELEASE_PATHS' })
    assert.throws(() => discoverReleases({ ...locations, environment: invalid }, domain), { code: 'CHECK_RELEASE_PATHS' })
  }
  assert.throws(() => discoverReleases(env), { code: 'SIGNATURE_INVALID' })
  const sig = join(second.directory, 'gis-release-manifest.v2.json.sig')
  chmodSync(sig, 0o600)
  writeFileSync(sig, Buffer.alloc(64))
  chmodSync(sig, 0o400)
  assert.throws(() => discoverReleases(env, domain), { code: 'SIGNATURE_INVALID' })
  assert.deepEqual(discoverReleases(locations, domain).map(row => row.digest), [first.digest, third.digest])
})

test('first run requires a choice, persists the selected digest and rejects another signed version at the same path', async t => {
  const { root, locations, first, second } = releases(t)
  environment(t, {
    GIS_LAUNCHER_RESOURCES: locations.resources, GIS_LAUNCHER_SIBLING: locations.sibling,
    GIS_LAUNCHER_SYSTEM_DATA: locations.systemData, GIS_LAUNCHER_RELEASE_DIR: undefined,
  })
  const home = join(root, 'home')
  const path = join(home, 'policy.json')
  const app = await testLauncher(home, false, provider)
  const configure = fields => app.dispatch({ action: 'configure', policy: { ...policy, ...fields } })
  try {
    const { releaseCandidates, packOptions } = await app.dispatch({ action: 'list' })
    assert.equal(releaseCandidates.length, 3)
    assert.deepEqual(packOptions, [])
    await assert.rejects(configure({}), { code: 'RELEASE_SELECTION_REQUIRED' })
    await assert.rejects(configure({ digest: '0'.repeat(64) }), { code: 'RELEASE_DIGEST_MISMATCH' })
    await assert.rejects(configure({ directory: first.directory, digest: second.digest }), { code: 'RELEASE_DIGEST_MISMATCH' })
    assert.equal(existsSync(path), false)
    await configure({ directory: first.directory, digest: first.digest })
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(saved.directory, first.directory)
    assert.equal(saved.digest, first.digest)
    await app.dispatch({ action: 'create', id: 'map', mode: 'oci', packs: ['gis-pack-vector-data'] })
    assert.equal((await app.dispatch({ action: 'verify', id: 'map' })).digest, first.digest)
  } finally { await app.close() }
  const store = join(locations.resources, 'releases')
  renameSync(store, join(root, 'removed'))
  renameSync(join(locations.sibling, 'releases'), store)
  renameSync(join(store, second.digest), first.directory)
  const restarted = await testLauncher(home, false, provider)
  try {
    for (const action of ['list', 'verify', 'start']) {
      await assert.rejects(restarted.dispatch({ action, id: 'map' }), { code: 'RELEASE_DIGEST_MISMATCH' })
    }
  } finally { await restarted.close() }
})

test('the host rejects an invalid environment directory until an explicit valid configuration overrides it', async t => {
  const { root, first, locations } = releases(t)
  environment(t, { GIS_LAUNCHER_RELEASE_DIR: '', GIS_LAUNCHER_RESOURCES: locations.resources })
  const app = await testLauncher(join(root, 'home'), false, provider)
  try {
    await assert.rejects(app.dispatch({ action: 'list' }), { code: 'CHECK_RELEASE_PATHS' })
    await assert.rejects(app.dispatch({ action: 'configure', policy }), { code: 'CHECK_RELEASE_PATHS' })
    await app.dispatch({ action: 'configure', policy: { ...policy, directory: first.directory } })
    assert.equal((await app.dispatch({ action: 'list' })).packOptions.length, 1)
  } finally { await app.close() }
})

test('doctor and credential reads reject an invalid host interpreter before execution', async t => {
  const calls = []
  const host = { os: 'win32', arch: 'x64', node: '24.18.0', free: () => 2048,
    run(cmd, ...args) { calls.push([cmd, ...args]); return null } }
  environment(t, { GIS_LAUNCHER_PYTHON: 'python.exe', GIS_LAUNCHER_PYTHON_SHA256: '0'.repeat(64) })
  const report = doctor('oci', '/', 1, host)
  assert.equal(report.checks.find(row => row.name === 'python').ok, false)
  assert.equal(calls.some(args => args.includes('-c')), false)
  await assert.rejects(windowsCredential('fixture'), { code: 'CHECK_LAUNCHER_PYTHON' })
})

test('Python ignores PATH, requires a verified override and rejects replacement before executing it',
  { skip: process.platform !== 'linux' }, t => {
    const { root, source, store, marker } = fixture(t)
    run(signer, 'test-sign', source)
    const fake = join(root, 'python3')
    writeFileSync(fake, '#!/bin/sh\necho ran > "' + marker + '"\n', { mode: 0o700 })
    environment(t, { PATH: root, GIS_LAUNCHER_PYTHON: undefined, GIS_LAUNCHER_PYTHON_SHA256: undefined })
    const python = trustedPython()
    const digest = createHash('sha256').update(readFileSync(python)).digest('hex')
    assert.equal(trustedPython(python, digest), python)
    const link = join(root, 'alias')
    symlinkSync(python, link)
    for (const path of ['python3', '', root, link, join(root, 'absent'), fake]) {
      assert.throws(() => trustedPython(path, digest), { code: 'CHECK_LAUNCHER_PYTHON' })
    }
    assert.throws(() => trustedPython(fake), { code: 'CHECK_LAUNCHER_PYTHON' })
    const directory = installRelease(source, store, domain)
    assert.equal(packOptions({ directory }, domain).length, 1)
    process.env.GIS_LAUNCHER_PYTHON = fake
    process.env.GIS_LAUNCHER_PYTHON_SHA256 = digest
    assert.equal(inspectRelease(directory, domain).digest, basename(directory))
    assert.throws(() => packOptions({ directory }, domain), { code: 'CHECK_LAUNCHER_PYTHON' })
    assert.equal(existsSync(marker), false)
  })
