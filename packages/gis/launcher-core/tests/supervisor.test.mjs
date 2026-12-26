/** Instance isolation at the signed DSH process boundary. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { doctor } from '../src/doctor.ts'
import { prepare } from '../src/packs.ts'
import { supervise } from '../src/supervisor.ts'
import { installed, switchHost } from './release-fixture.mjs'

function environment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
}

function setup(t, bin = '', withDeveloper = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-isolation-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const release = installed(t, bin, withDeveloper)
  function launch(name, packs = ['gis-pack-vector-data'], authorize = false) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return supervise({ dir, ...release, authorize, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
      config: { mode: 'native', engine: 'docker', packs },
      session: { token: 'a'.repeat(43), revoke: async () => {} }, url: 'http://127.0.0.1:1', graceMs: 200, readyMs: 5000 })
  }
  return { root, launch, ...release }
}

test('signed children use private sibling roots and a fresh doctor result for each process', async t => {
  const { root, launch } = setup(t, `
    import { writeFileSync } from 'node:fs'
    import { basename, dirname } from 'node:path'
    const { DSH_HOME: home, GIS_WORKSPACE_ROOT: workspace, DSH_FS_READ_ROOTS: read,
      GIS_ASSET_ROOT: assets, GIS_ASSET_IMPORT_ROOT: imports, GIS_DOCTOR_SNAPSHOT: snapshot,
      GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: tier } = process.env
    const leaked = ['GIS_OTHER', 'DEEPSEEK_API_KEY', 'GIS_LAUNCHER_ENV_FILE'].some(key => key in process.env)
    writeFileSync('receipt.json', JSON.stringify({ home, workspace, read, assets, imports, snapshot,
      digest, tier, leaked, profile: process.argv[3] }))
    if (basename(dirname(workspace)) === 'second') process.exit(1)
    console.log('dsh web: http://127.0.0.1:3210/?token=local')
    process.stdin.ref()
  `)
  const digest = 'ab'.repeat(32)
  environment(t, {
    GIS_ASSET_ROOT: root, GIS_ASSET_IMPORT_ROOT: root, GIS_WORKSPACE_ROOT: root,
    DSH_FS_READ_ROOTS: root, GIS_DOCTOR_SNAPSHOT: join(root, 'forged.json'), GIS_OTHER: 'ambient',
    GIS_QGIS_PROCESSING_SHA256: digest, GIS_SCIENTIFIC_MEMORY_TIER_GIB: '6', DEEPSEEK_API_KEY: 'fixture',
    GIS_LAUNCHER_ENV_FILE: join(root, 'unused'),
  })
  function receipt(name) {
    const dir = join(root, name)
    const workspace = join(dir, 'workspace')
    const row = JSON.parse(readFileSync(join(workspace, 'receipt.json'), 'utf8'))
    assert.equal(row.workspace, workspace)
    assert.equal(row.read, workspace)
    assert.equal(row.digest, digest)
    assert.equal(row.tier, '6')
    assert.equal(row.leaked, false)
    assert.equal(row.profile, 'gis-core')
    const siblings = new Set([row.workspace, row.home, row.assets, row.imports])
    assert.equal(siblings.size, 4)
    for (const path of siblings) {
      assert.equal(dirname(realpathSync(path)), dir)
      assert.ok(statSync(path).isDirectory())
    }
    assert.equal(dirname(row.snapshot), dir)
    return row
  }
  const started = Date.now()
  const first = launch('first')
  let snapshot
  try {
    await first.ready
    const row = receipt('first')
    snapshot = row.snapshot
    const info = statSync(snapshot)
    if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600)
    const report = JSON.parse(readFileSync(snapshot, 'utf8'))
    assert.ok(report.observedAt >= started && report.observedAt <= Date.now())
    const { capabilities, ready, degraded } = doctor('native', join(root, 'first'), 2 ** 30, undefined, false, {
      engine: 'docker', packs: ['gis-pack-vector-data'], authoringAuthorized: false,
    })
    assert.deepEqual(report, {
      schemaVersion: 2, observedAt: report.observedAt, profiles: [{ name: row.profile, ready, degraded }],
      capabilities, ready, degraded, mode: 'native', engine: 'docker', packs: ['gis-pack-vector-data'],
    })

    const second = launch('second')
    try {
      await assert.rejects(second.ready, /DSH_EXITED/)
      await second.exit
      assert.equal(existsSync(receipt('second').snapshot), false)
      assert.equal(statSync(snapshot).mtimeMs, info.mtimeMs)
    } finally {
      if (process.platform === 'win32') await assert.rejects(second.stop(), { code: 'CHECK_CLEANUP_LOG' })
      else await second.stop()
    }
  } finally { await first.stop() }
  assert.equal(existsSync(snapshot), false)
  assert.equal(existsSync(join(root, 'first', 'dev-extensions')), false)
  assert.throws(() => launch('missing-dev', ['gis-pack-geoai-dev'], true), { code: 'PACK_SET_INVALID' })
  assert.equal(existsSync(join(root, 'missing-dev', 'dev-extensions')), false)
})

test('Windows cleanup cannot confirm the tree after the Host exits before readiness', async t => {
  const { launch } = setup(t, 'process.exit(1)')
  const host = launch('early')
  await assert.rejects(host.ready, { code: 'DSH_EXITED' })
  await host.exit
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('only launch of an installed developer pack with a fresh grant supplies Host extension storage', {
  skip: process.platform === 'win32',
}, async t => {
  const { root, release, domain, launch } = setup(t, `
    import { readFileSync, writeFileSync } from 'node:fs'
    const patch = readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8')
    const storage = patch.match(/  config: (.+)/)[1]
    if (process.env.GIS_TRUSTED_DEV_EXTENSIONS) process.exit(1)
    writeFileSync('storage.json', storage)
    console.log('dsh web: http://127.0.0.1:3210/?token=local')
    process.stdin.ref()
  `, true)
  environment(t, { GIS_TRUSTED_DEV_EXTENSIONS: '{"forged":true}' })
  const packs = ['gis-pack-geoai-dev']
  const dir = join(root, 'dev')
  mkdirSync(dir, { mode: 0o700 })
  assert.equal(prepare(release, packs, true, domain, undefined, dir).devExtensions, undefined)
  assert.throws(() => launch('dev', packs), { code: 'DEVELOPER_GRANT_REQUIRED' })
  assert.equal(existsSync(join(dir, 'dev-extensions')), false)

  let previous
  for (let launchCount = 0; launchCount < 2; launchCount++) {
    const host = launch('dev', packs, true)
    try {
      await host.ready
      const storage = JSON.parse(readFileSync(join(dir, 'workspace', 'storage.json'), 'utf8'))
      assert.equal(dirname(storage.root), dir)
      assert.equal(dirname(storage.extensions.storeRoot), storage.root)
      assert.equal(dirname(storage.keyDirectory), storage.root)
      if (previous) assert.deepEqual(storage, previous)
      previous = storage
    } finally { await host.stop() }
  }
})

test('supervisor refuses aliased roots, ambiguous read paths and invalid deployment values', t => {
  const { root, launch } = setup(t)
  const dir = join(root, 'alias')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  symlinkSync(join(dir, 'assets'), join(dir, 'asset-imports'), 'junction')
  assert.throws(() => launch('alias'), /UNSAFE_DIRECTORY/)
  assert.throws(() => launch('two' + delimiter + 'roots'), /UNSAFE_DIRECTORY/)
  environment(t, { GIS_QGIS_PROCESSING_SHA256: 'x'.repeat(64) })
  assert.throws(() => launch('bad'), /INVALID_QGIS_DIGEST/)
  process.env.GIS_QGIS_PROCESSING_SHA256 = 'a'.repeat(64)
  environment(t, { GIS_SCIENTIFIC_MEMORY_TIER_GIB: '12' })
  assert.throws(() => launch('bad'), /INVALID_SCIENTIFIC_MEMORY_TIER/)
})

test('the launch generation and authenticated busy reply keep admission open; a forged reply cannot freeze', async t => {
  const { root, launch } = setup(t, switchHost)
  const host = launch('signed')
  try {
    const { url } = await host.ready
    const workspace = join(root, 'signed', 'workspace')
    writeFileSync(join(workspace, 'busy'), '')
    assert.equal(await host.freeze(randomUUID(), 1000), 'busy')
    assert.equal(await (await fetch(url)).text(), 'open')
    rmSync(join(workspace, 'busy'))
    writeFileSync(join(workspace, 'forge'), '')
    await assert.rejects(host.freeze(randomUUID(), 150), { code: 'FREEZE_UNCONFIRMED' })
  } finally { await host.stop() }
})

test('failed session revocation still terminates the child and prevents a verified stop', async t => {
  const { root, release, domain } = setup(t, switchHost)
  let attempts = 0
  const host = supervise({
    dir: root, release, domain, authorize: false, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
    config: { mode: 'native', engine: 'docker', packs: ['gis-pack-vector-data'] },
    session: { token: 'b'.repeat(43), async revoke() { attempts++; throw new Error('revocation unavailable') } },
    url: 'http://127.0.0.1:1', graceMs: 200, readyMs: 5000,
  })
  const { url } = await host.ready
  await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  await assert.rejects(host.stop(), { code: 'CHECK_CLEANUP_LOG' })
  await host.exit
  assert.equal(attempts, 1)
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }))
})
