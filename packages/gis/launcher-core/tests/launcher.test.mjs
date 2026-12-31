/** Local instance, IPC, platform adapter, shutdown and redaction checks. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { chmodSync, closeSync, existsSync, openSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { ResourceBroker } from '../../sandbox-runner/src/resource-broker.ts'
import { reap } from '../src/containers.ts'
import { credentials } from '../src/credentials.ts'
import { doctor } from '../src/doctor.ts'
import { instances, instanceId, settings } from '../src/instances.ts'
import { launcher, testLauncher } from '../src/index.ts'
import { supervise, superviseReplacement } from '../src/supervisor.ts'
import { fixture, installed, run, signer, switchHost } from './release-fixture.mjs'

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis launcher 空间-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const config = { mode: 'native', packs: ['gis-pack-vector-data'] }

const priorBrokerDb = process.env.GIS_RESOURCE_BROKER_DB
let brokerDir
before(() => {
  brokerDir = mkdtempSync(join(process.platform === 'linux' ? '/var/tmp' : tmpdir(), 'gis-launcher-broker-'))
  process.env.GIS_RESOURCE_BROKER_DB = join(brokerDir, 'broker.sqlite')
})
after(() => {
  if (priorBrokerDb === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
  else process.env.GIS_RESOURCE_BROKER_DB = priorBrokerDb
  if (brokerDir) rmSync(brokerDir, { recursive: true, force: true })
})

test('launcher Doctor forwards the explicit OCI engine and pack selection and rejects invalid settings', async t => {
  const app = await launcher(temp(t))
  t.after(() => app.close())
  const request = { action: 'gis-doctor', mode: 'oci', engine: 'podman', packs: ['gis-pack-terrain-hydro', 'gis-pack-remote-sensing'] }
  const report = await app.dispatch(request)
  assert.equal(report.engine, 'podman')
  assert.deepEqual(report.packs, request.packs)
  assert.ok(report.capabilities.core_vector_table.affectedTools.includes('vector.reproject'))
  for (const invalid of [{ engine: 'other' }, { packs: [42] }, { packs: ['../secret'] }]) {
    await assert.rejects(app.dispatch({ ...request, ...invalid }), { code: 'INVALID_SETTINGS' })
  }
})

test('portable IDs, independent homes, selected config replacement and deletion', async t => {
  const root = temp(t)
  for (const bad of ['aux', 'com1', 'lpt0', 'NUL', 'name:ads', 'A', '..', 'a.', 'a ', 'a/b', 'a\\b', 'D:\\gis']) {
    assert.throws(() => instanceId(bad))
  }
  assert.equal(win32.join('D:\\项目 数据', 'instances', instanceId('geo-2')), 'D:\\项目 数据\\instances\\geo-2')
  const app = await launcher(root)
  try {
    for (const id of ['one', 'two']) await app.dispatch({ action: 'create', id, ...config })
    await assert.rejects(app.dispatch({ action: 'create', id: 'one', ...config }))
    await app.dispatch({ action: 'select', id: 'two' })
    await app.dispatch({ action: 'update', ...config, mode: 'oci', engine: 'podman', authorizeGeoaiDev: true })
    const state = await app.dispatch({ action: 'list' })
    assert.deepEqual(state.instances.map(row => row.mode), ['native', 'oci'])
    assert.equal(state.instances[1].authorizeGeoaiDev, undefined)
    assert.deepEqual(state.usage, await app.dispatch({ action: 'usage' }))
    assert.equal(state.usage.totalTokens, 0)
    assert.deepEqual(state.packOptions, [])
    await assert.rejects(app.messages('one', 'r', '{}', AbortSignal.timeout(1000)), /NOT_RUNNING/)
    assert.equal(state.selected, 'two')
    await assert.rejects(app.dispatch({ action: 'delete' }))
    await app.dispatch({ action: 'delete', id: 'two' })
    const store = instances(root)
    assert.equal(store.selected(), null)
    assert.deepEqual(readdirSync(store.path('one')).sort(), ['config.json', 'home', 'workspace'])
    symlinkSync(store.path('one'), join(root, 'instances', 'evil'), 'junction')
    assert.throws(() => store.delete('evil'))
  } finally { await app.close() }
})

test('saved choices can grow beyond the original pack directory', () => {
  const packs = Array.from({ length: 24 }, (_, index) => 'gis-pack-example-' + index)
  assert.deepEqual(settings({ mode: 'oci', packs: [...packs, packs[0]] }).packs, packs)
  const saved = ['gis-pack-cartography', 'gis-pack-cartography-pro', 'gis-pack-qgis']
  assert.deepEqual(settings({ mode: 'native', packs: saved }).packs, saved)
})

test('stdio JSON IPC handles malformed records and persists selection across CLI processes', t => {
  const dir = temp(t)
  const input = ['{', JSON.stringify({ action: 'create', id: 'x', ...config }),
    '{"action":"select","id":"x"}', '{"action":"list"}'].join('\n')
  const run = action => spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), dir, action],
    { input, timeout: 5000, encoding: 'utf8' })
  const proc = run('serve')
  assert.equal(proc.status, 0)
  const rows = proc.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(rows[0].error)
  assert.equal(rows[3].result.selected, 'x')
  assert.equal(JSON.parse(run('list').stdout).selected, 'x')
  assert.equal(existsSync(join(dir, 'host')), false)
})

test('credential initialization refuses public CLI, unmarked serve pipes and redirected files', t => {
  const dir = temp(t)
  const cli = join(import.meta.dirname, '../src/cli.ts')
  const input = '{"action":"init-credential","key":"fixture"}\n'
  const env = { ...process.env }
  delete env.GIS_LAUNCHER_NATIVE_PIPE
  const options = { env, encoding: 'utf8', timeout: 5000 }
  const direct = spawnSync(process.execPath, [cli, dir, 'init-credential'], options)
  assert.equal(direct.status, 1)
  assert.equal(JSON.parse(direct.stderr).error, 'PRIVATE_PIPES_REQUIRED')
  const publicPipe = spawnSync(process.execPath, [cli, dir, 'serve'], { ...options, input })
  assert.deepEqual(JSON.parse(publicPipe.stdout), { error: 'PRIVATE_PIPES_REQUIRED' })
  const file = join(dir, 'commands')
  writeFileSync(file, input)
  const fd = openSync(file, 'r')
  try {
    const redirected = spawnSync(process.execPath, [cli, dir, 'serve'], {
      ...options, env: { ...env, GIS_LAUNCHER_NATIVE_PIPE: '1' }, stdio: [fd, 'pipe', 'pipe'],
    })
    assert.equal(redirected.status, 1)
    assert.equal(JSON.parse(redirected.stderr).error, 'PRIVATE_PIPES_REQUIRED')
    assert.equal(redirected.stdout, '')
  } finally { closeSync(fd) }
})

test('a file cannot receive a private IPC response', t => {
  const dir = temp(t)
  const file = join(dir, 'capture')
  const fd = openSync(file, 'wx')
  try {
    const proc = spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), dir, 'serve'],
      { input: '{"action":"list"}\n', stdio: ['pipe', fd, 'pipe'], encoding: 'utf8', timeout: 5000 })
    assert.equal(proc.status, 1)
    assert.equal(JSON.parse(proc.stderr).error, 'PRIVATE_PIPES_REQUIRED')
  } finally { closeSync(fd) }
  assert.equal(readFileSync(file).length, 0)
})

function probes(os, answers = {}) {
  const calls = []
  return {
    calls, os, node: '24.18.0', arch: os === 'darwin' ? 'arm64' : 'x64', free: () => 2048,
    python: () => '/signed/python3',
    run(cmd, ...args) {
      if (args.at(-1)?.includes('import sqlite3,sys') && Object.hasOwn(answers, 'sqlite3')) return answers.sqlite3
      if (args.at(-1)?.includes('from osgeo import gdal')) {
        calls.push('osgeo.gdal')
        if (Object.hasOwn(answers, 'osgeo.gdal')) return answers['osgeo.gdal']
      }
      calls.push(cmd)
      if (Object.hasOwn(answers, cmd)) return answers[cmd]
      if (cmd === '/usr/bin/bwrap' && args.includes('--unshare-all')) {
        return args.includes('offscreen') ? 'gis-pyqgis-render-ok' : 'gis-hardware-ok'
      }
      if (cmd === 'xpra' && args[0] === '--version') return 'xpra v6.4'
      return 'ok'
    },
  }
}

function ociProbe(reason = null) {
  return {
    engine: 'docker',
    probe(engine, image) {
      assert.equal(engine, 'docker')
      assert.equal(image, 'gis-oci-cpu')
      return {
        engine, enginePath: reason === 'OCI_ENGINE_MISSING' ? null : '/signed/docker',
        daemonReady: reason === null, image: image + ':v7',
        imagePresent: reason === null ? true : null, gdalProjReady: reason === null ? true : null, reason,
      }
    },
  }
}

test('Windows OCI lists missing engine and WSL2 remediation, with a working VM alternative', () => {
  const host = probes('win32', { docker: null, podman: null, 'wsl.exe': 'Ubuntu Stopped 1', 'powershell.exe': null,
    'cmdkey.exe': 'Currently stored credentials for gis-launcher-core/deepseek:\n* NONE *' })
  const result = doctor('oci', 'D:\\GIS', 1000, host, false, ociProbe('OCI_ENGINE_MISSING'))
  assert.equal(result.ready, false)
  assert.equal(result.capabilities.oci_sandbox.reason.code, 'OCI_ENGINE_MISSING')
  assert.ok(result.checks.find(row => row.name === 'engine').remediation.some(fix => fix.label === 'Docker Desktop'))
  for (const text of ['Docker or Podman', 'wsl --install', 'DPAPI', 'Credential Manager']) {
    assert.ok(result.checks.some(row => !row.ok && row.action.includes(text)))
  }
  assert.ok(!host.calls.includes('osgeo.gdal'))
  const configured = { ...ociProbe(), credential: { backend: 'credential-manager', status: 'configured' } }
  const healthy = doctor('oci', 'D:\\GIS', 1, probes('win32', { 'wsl.exe': 'Ubuntu Running 2', docker: null }), false, configured)
  assert.equal(healthy.wsl2, true)
  assert.ok(healthy.ready)
  const legacy = probes('win32', { 'powershell.exe': 'ok', 'cmdkey.exe': 'LegacyGeneric:target=gis-launcher-core/deepseek' })
  for (const status of ['missing', 'backend-unavailable', 'verification-failed']) {
    const report = doctor('oci', 'D:\\GIS', 1, legacy, false, {
      ...ociProbe(), credential: { backend: 'credential-manager', status },
    })
    assert.equal(report.ready, false)
    assert.equal(report.credential.status, status)
    assert.match(report.checks.find(row => row.name === 'keyring').action, /DPAPI XML.*re-enter/u)
  }
  assert.equal(doctor('oci', 'D:\\GIS', 1, legacy, false, ociProbe()).ready, false)
  assert.ok(!legacy.calls.some(command => ['powershell.exe', 'cmdkey.exe'].includes(command)))
  assert.equal(doctor('native', 'D:\\GIS', 1, probes('win32')).ready, false)
})

test('doctor includes hardware evidence without changing prerequisite readiness', () => {
  const host = probes('linux')
  const run = host.run
  Object.assign(host, {
    resources: () => ({
      cpu: { logicalCores: 12, physicalCores: 6, availableCores: 5, platform: 'linux', arch: 'x64' },
      ram: { totalMiB: 9000, availableMiB: 4800 },
    }),
    run(command, ...args) {
      if (command === 'nvidia-smi') return 'GPU-12345678-1234-1234-1234-123456789abc, sample, 2500, 2200, Disabled, 8.6'
      return run(command, ...args)
    },
  })
  const { hardwareProfile, ready, checks } = doctor('native', '/', 10, host)
  assert.ok(ready)
  assert.deepEqual(checks.filter(row => !row.ok), [])
  assert.equal(hardwareProfile.cpu.logicalCores, 12)
  assert.equal(hardwareProfile.ram.availableMiB, 4800)
  assert.equal(hardwareProfile.backends.cpu.isolationTier, 'cpu_only')
  assert.equal(hardwareProfile.backends.cuda.detected, true)
  assert.equal(hardwareProfile.backends.cuda.runnableInSandbox, false)
  assert.match(hardwareProfile.backends.cuda.reason, /bwrap/)
})

test('doctor reports suspected fake-IP and stale Broker capacity as private, read-only advice', { skip: process.platform !== 'linux' }, t => {
  const path = join(temp(t), 'broker.sqlite')
  const previousPath = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = path
  t.after(() => {
    if (previousPath === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousPath
  })
  const host = probes('linux')
  host.resources = () => ({ cpu: { logicalCores: 4, availableCores: 4 }, ram: { totalMiB: 8192, availableMiB: 4096 } })
  const options = { packs: ['gis-pack-vector-data'] }
  const baseline = doctor('native', '/', 10, host, false, options)
  assert.equal(baseline.hints, undefined)
  assert.equal(baseline.broker.status, 'uninitialized')
  assert.equal(baseline.broker.availableRamMiB, null)
  assert.equal(existsSync(path), false)
  assert.equal(baseline.ready, true)
  assert.equal(baseline.degraded, false)

  const broker = new ResourceBroker(path, host.resources)
  try {
    const grant = broker.estimate('standard', { ramMiB: 512 })
    assert.equal(broker.reserve(grant).ok, true)
    assert.equal(broker.reserve(grant).ok, true)
  } finally {
    broker.close()
  }
  const db = new DatabaseSync(path)
  try {
    db.exec('UPDATE resource_leases SET heartbeat_at=0')
    db.exec('UPDATE resource_leases SET owner_pid=2147483647 WHERE lease_generation=2')
  } finally {
    db.close()
  }
  const before = readFileSync(path)
  const files = readdirSync(join(path, '..'))
  host.interfaces = () => ({ 'private-proxy-interface': [{ address: '::ffff:c612:5', family: 'IPv6' }] })
  const report = doctor('native', '/', 10, host, false, options)
  assert.deepEqual(report.hints, [
    { code: 'FAKE_IP_PROXY_DETECTED' },
    { code: 'RESOURCE_BROKER_CAPACITY', available: { cpuThreads: 2, ramMiB: 3072 },
      total: { cpuThreads: 4, ramMiB: 4096 }, staleLeases: 2 },
  ])
  assert.deepEqual(report.broker, { status: 'ready', active: 2, quarantined: 0, availableRamMiB: 3072,
    lockedRamMiB: 1024, totalRamMiB: 4096, stale: 1, orphaned: 1 })
  assert.deepEqual(doctor('native', '/', 10, host, false, { ...options, forLaunch: true }).broker, report.broker)
  assert.deepEqual(report.checks, baseline.checks)
  assert.deepEqual(report.profiles, baseline.profiles)
  assert.equal(report.ready, true)
  assert.equal(report.degraded, false)
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(readdirSync(join(path, '..')), files)

  writeFileSync(path, 'invalid database')
  const unreadable = doctor('native', '/', 10, host, false, options)
  assert.deepEqual(unreadable.hints, [{ code: 'FAKE_IP_PROXY_DETECTED' }, { code: 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE' }])
  assert.deepEqual(unreadable.broker, { status: 'read_error', active: null, quarantined: null, availableRamMiB: null,
    lockedRamMiB: null, totalRamMiB: null, stale: null, orphaned: null })
  assert.equal(unreadable.ready, true)
  assert.equal(unreadable.degraded, false)
  assert.equal(readFileSync(path, 'utf8'), 'invalid database')
})

test('signed desktop Doctor reads live Broker capacity and keeps readiness when inspection is unavailable',
  { skip: process.platform !== 'linux' }, t => {
    const { root } = fixture(t)
    const trusted = join(root, 'trusted')
    run(signer, 'release-build', trusted, join(root, 'publisher.key'))
    const path = join(root, 'broker.sqlite')
    const resources = { cpu: { logicalCores: 4, availableCores: 4 }, ram: { totalMiB: 8192, availableMiB: 4096 } }
    function diagnose(dbPath) {
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
        import { doctor } from './packages/gis/launcher-core/src/doctor.ts'
        const host = (${probes.toString()})('linux')
        host.resources = () => (${JSON.stringify(resources)})
        console.log(JSON.stringify(doctor('native', process.cwd(), 10, host, false, { packs: ['gis-pack-vector-data'] })))
      `], { cwd: trusted, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', GIS_RESOURCE_BROKER_DB: dbPath },
        encoding: 'utf8', timeout: 10_000 })
      assert.equal(result.status, 0, result.stderr || String(result.error))
      const { hints, ready, degraded } = JSON.parse(result.stdout)
      assert.equal(ready, true)
      assert.equal(degraded, false)
      return hints
    }

    assert.equal(diagnose(path), undefined)
    assert.equal(existsSync(path), false)
    const broker = new ResourceBroker(path, () => resources)
    try {
      broker.reserve(broker.estimate('standard', { ramMiB: 512 }))
      assert.deepEqual(diagnose(path), [{ code: 'RESOURCE_BROKER_CAPACITY',
        available: { cpuThreads: 3, ramMiB: 3584 }, total: { cpuThreads: 4, ramMiB: 4096 }, staleLeases: 0 }])
    } finally {
      broker.close()
    }

    const invalid = join(root, 'invalid.sqlite')
    writeFileSync(invalid, 'invalid database')
    const unavailable = [{ code: 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE' }]
    assert.deepEqual(diagnose(invalid), unavailable)
    const module = join(trusted, 'packages/gis/sandbox-runner/lib/resource-broker.mjs')
    chmodSync(dirname(module), 0o700)
    rmSync(module)
    assert.deepEqual(diagnose(path), [{ code: 'RESOURCE_BROKER_CAPACITY', available: { cpuThreads: 3, ramMiB: 3584 },
      total: { cpuThreads: 4, ramMiB: 4096 }, staleLeases: 0 }])
  })

test('supervisor projects Broker health and refuses both forms of RAM exhaustion before starting a Host',
  { skip: process.platform !== 'linux' }, async t => {
    const dir = temp(t)
    const path = join(dir, 'broker.sqlite')
    const previous = process.env.GIS_RESOURCE_BROKER_DB
    const launch = { dir, ...installed(t, `
      process.on('SIGTERM', () => process.exit(0))
      console.log('dsh web: http://127.0.0.1:12345/?token=fixture')
      process.stdin.resume()
      process.stdin.ref()
    `), config, defaultModel: 'deepseek-flash', minBytes: 1,
    session: { token: 'mock', revoke: async () => {} }, url: 'http://127.0.0.1:1', graceMs: 100, readyMs: 3000 }
    let host
    process.env.GIS_RESOURCE_BROKER_DB = path
    try {
      host = supervise(launch)
      await host.ready
      const artifacts = () => readdirSync(dir).filter(name => name.endsWith('.doctor.json') || name.endsWith('.yml')).sort()
      const original = artifacts()
      const snapshot = join(dir, original.find(name => name.endsWith('.doctor.json')))
      assert.equal(JSON.parse(readFileSync(snapshot, 'utf8')).broker.status, 'uninitialized')
      assert.equal(existsSync(path), false)

      const broker = new ResourceBroker(path, () => ({ cpu: { logicalCores: 4, availableCores: 4 },
        ram: { totalMiB: 8192, availableMiB: 4096 } }))
      try {
        assert.equal(broker.reserve(broker.estimate('standard', { ramMiB: 512 })).ok, true)
      } finally {
        broker.close()
      }
      for (const [state, status, code] of [
        ['reserved', 'busy', 'BROKER_EXHAUSTED'], ['quarantined', 'quarantine_blocked', 'BROKER_QUARANTINED'],
      ]) {
        const db = new DatabaseSync(path)
        try {
          db.prepare('UPDATE resource_leases SET state = ?, reconcile_state = ?, ram_mib = ?')
            .run(state, state === 'quarantined' ? 'pending' : null, Number.MAX_SAFE_INTEGER)
        } finally {
          db.close()
        }
        const before = readFileSync(path)
        const refusal = { code, status: 409, message: /docs\/gis\/operations\.zh\.md#recover-broker-leases.*offline broker-cli\.ts/u }
        assert.throws(() => supervise(launch), refusal)
        await assert.rejects(superviseReplacement(launch), refusal)
        assert.equal(await host.refreshDoctor(), true)
        const health = JSON.parse(readFileSync(snapshot, 'utf8'))
        assert.equal(health.ready, false)
        assert.equal(health.profiles[0].ready, false)
        assert.equal(health.capabilities.core_vector_table.reason.code, code)
        assert.equal(health.broker.status, status)
        assert.equal(health.broker.availableRamMiB, 0)
        assert.equal(health.broker.quarantined, Number(state === 'quarantined'))
        assert.ok(!JSON.stringify(health).includes(path))
        assert.deepEqual(readFileSync(path), before)
        assert.deepEqual(artifacts(), original)
      }
    } finally {
      try { await host?.stop() }
      finally {
        if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
        else process.env.GIS_RESOURCE_BROKER_DB = previous
      }
    }
  })

test('host extras degrade diagnostics without blocking native or OCI launch', () => {
  const linux = probes('linux', { xpra: null, '/usr/bin/test': null, gdal_translate: null })
  const healthy = doctor('native', '/', 10, linux)
  assert.equal(healthy.ready, true)
  assert.equal(healthy.degraded, true)
  assert.deepEqual(healthy.checks.filter(check => !check.required && !check.ok).map(check => check.name),
    ['xpra', 'xpra-html5', 'gdal_translate'])
  assert.ok(healthy.checks.find(check => check.name === 'xpra-html5').remediation.some(fix => fix.command === 'sudo apt install xpra-html5'))
  const blocked = doctor('native', '/', 10, probes('linux', { 'osgeo.gdal': null }))
  assert.equal(blocked.ready, false)
  assert.ok(blocked.checks.find(check => check.name === 'gdal').required)
  for (const [os, expected] of [['darwin', 'brew install'], ['win32', 'winget install']]) {
    const report = doctor('oci', '/', 10, probes(os, { docker: null, podman: null, gdal_translate: null }),
      false, ociProbe('OCI_ENGINE_MISSING'))
    assert.equal(report.ready, false)
    assert.equal(report.degraded, true)
    const engine = report.checks.find(check => check.name === 'engine')
    assert.ok(engine.required)
    assert.ok(engine.remediation.some(fix => fix.platform === os && fix.command.startsWith(expected)))
    assert.ok(report.checks.find(check => check.name === 'gdal_translate').remediation.every(fix => fix.platform === os))
  }
})

test('native raster clipping reports the worker path independently of the host CLI', () => {
  const host = probes('linux', { '/usr/bin/gdal_translate': null, '/bin/gdal_translate': null })
  const { checks, ready, degraded } = doctor('native', '/', 10, host)
  assert.equal(ready, true)
  assert.equal(degraded, true)
  assert.equal(checks.find(row => row.name === 'gdal_translate').ok, true)
  const worker = checks.find(row => row.name === 'worker.gdal_translate')
  assert.equal(worker.ok, false)
  assert.equal(worker.required, false)
  assert.match(worker.action, /worker PATH \(\/usr\/bin:\/bin\).*gdal:cliprasterbyextent/u)
  const oci = doctor('oci', '/', 10, probes('linux', { gdal_translate: null }), false, ociProbe())
  assert.equal(oci.checks.some(row => row.name === 'worker.gdal_translate'), false)
  assert.match(oci.checks.find(row => row.name === 'gdal_translate').action, /host PATH.*worker PATH/u)
})

test('macOS checks Apple Keychain and rejects a stopped Linux VM', () => {
  const ok = probes('darwin')
  const volume = '/Users/test/Library/Application Support/地理 项目'
  ok.free = path => {
    assert.equal(path, volume)
    return 2048
  }
  const probe = ok.run
  ok.run = (command, ...args) => {
    if (command === 'security') assert.deepEqual(args, ['default-keychain'])
    return probe(command, ...args)
  }
  assert.ok(doctor('oci', volume, 20, ok, false, ociProbe()).ready)
  assert.ok(ok.calls.includes('security') && !ok.calls.includes('wsl.exe'))
  const bad = doctor('oci', '/', 20, probes('darwin', { security: null, podman: null }), false, ociProbe('OCI_DAEMON_UNAVAILABLE'))
  assert.deepEqual(bad.checks.filter(row => !row.ok).map(row => row.name), ['keyring', 'vm', 'oci-worker'])
  assert.equal(bad.capabilities.oci_sandbox.reason.code, 'OCI_DAEMON_UNAVAILABLE')
  assert.equal(doctor('native', volume, 20, ok).ready, false)
})

test('macOS credential lookup invokes the isolated Keychain helper by its space-containing Python path',
  { skip: process.platform === 'win32' }, async t => {
    const root = temp(t)
    const helper = join(root, 'trusted python')
    writeFileSync(helper, `#!/bin/sh
[ "$#" -eq 8 ] && [ "$1 $2 $3 $4" = "-I -B -S -c" ] || exit 1
case "$5" in
  */System/Library/Frameworks/Security.framework/Security*) ;;
  *) exit 1 ;;
esac
[ "$6 $7 $8" = "read gis-launcher-core deepseek" ] || exit 1
printf '%s' fixture
`)
    chmodSync(helper, 0o700)
    assert.equal(await credentials(false, { platform: 'darwin', python: () => helper, spawn })('flash'), 'fixture')
  })

test('Linux memory credentials load the configured env file', { skip: process.platform !== 'linux' }, t => {
  const envFile = join(temp(t), 'credentials.env')
  writeFileSync(envFile, 'DEEPSEEK_API_KEY=fixture\n', { mode: 0o600 })
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { credentials } from '${new URL('../src/credentials.ts', import.meta.url).href}'
    assert.equal(await credentials(true)('flash'), 'fixture')
  `], { env: { GIS_LAUNCHER_ENV_FILE: envFile }, timeout: 5000, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
})

test('Linux memory opt-in rejects unset and blank env-file paths before initializing the launcher',
  { skip: process.platform !== 'linux' }, t => {
    const root = temp(t)
    for (const env of [{}, { GIS_LAUNCHER_ENV_FILE: '' }, { GIS_LAUNCHER_ENV_FILE: '  ' }]) {
      const child = spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), root, 'list', '--authorize-memory'],
        { env, timeout: 5000, encoding: 'utf8' })
      assert.equal(child.status, 1, child.stderr)
      assert.deepEqual(JSON.parse(child.stderr), { error: 'SET_GIS_LAUNCHER_ENV_FILE' })
    }
    assert.deepEqual(readdirSync(root), [])
  })

test('Linux native probes Python, GDAL, bwrap, keyring, version and disk independently of OCI', () => {
  assert.ok(doctor('native', '/', 10, probes('linux', { docker: null, podman: null })).ready)
  const bindings = probes('linux', { 'osgeo.gdal': null })
  assert.deepEqual(doctor('native', '/', 10, bindings).checks.filter(row => !row.ok).map(row => row.name), ['gdal'])
  const broken = probes('linux', { '/usr/bin/bwrap': null, sqlite3: null, 'osgeo.gdal': null, gdbus: null })
  broken.node = '24.8.0'
  assert.deepEqual(doctor('native', '/', 4096, broken).checks.filter(row => !row.ok).map(row => row.name),
    ['node', 'disk', 'keyring', 'python', 'bwrap', 'gdal'])
  assert.equal(doctor('oci', '/', 10, probes('linux', { 'osgeo.gdal': null, '/usr/bin/bwrap': null }), false, ociProbe()).ready, true)
})

test('memory authorization waives only the Linux keyring prerequisite', () => {
  const linux = probes('linux', { gdbus: null })
  assert.equal(doctor('native', '/', 10, linux).ready, false)
  linux.calls.length = 0
  const memory = doctor('native', '/', 10, linux, true)
  assert.ok(memory.ready)
  assert.ok(!memory.checks.some(row => row.name === 'keyring'))
  assert.ok(!linux.calls.includes('gdbus'))
  assert.equal(doctor('native', '/', 4096, linux, true).ready, false)
  const mac = probes('darwin', { security: null })
  assert.ok(doctor('oci', '/', 10, mac, true, ociProbe()).checks.some(row => row.name === 'keyring' && row.required && !row.ok))
})

for (const prefix of ['/run/desktop/mnt/host/d/', '/mnt/d/']) {
  test('only matching instance /app mounts are removed under ' + prefix, () => {
    const ours = 'gis-task-' + 'a'.repeat(32)
    const other = 'gis-task-' + 'b'.repeat(32)
    const names = new Set([ours, other, 'database'])
    reap('docker', 'D:\\GIS', (...args) => {
      const name = args.at(-1)
      if (args[0] === 'ps') return [...names].join('\r\n')
      if (args[0] === 'inspect') return JSON.stringify([{ Destination: '/app',
        Source: prefix + (name === ours ? 'GIS' : 'GIS2') + '/.' + name + '/app' }])
      assert.deepEqual(args, ['rm', '-f', '-v', ours])
      names.delete(name)
    })
    assert.deepEqual([...names], [other, 'database'])
    assert.throws(() => reap('podman', '/data', () => { throw new Error('unavailable') }))
  })
}

test('supervisor filters environment, converts DSH auth, archives safe events and forces an unresponsive host down', async t => {
  const dir = temp(t)
  let called = false
  const token = 'local-session-only'
  const server = createServer((req, res) => {
    called = req.headers.authorization === 'Bearer ' + token && !req.headers['x-api-key'] && req.url === '/v1/messages'
    res.end('ok')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const release = installed(t, `
    import assert from 'node:assert/strict'
    import { createServer } from 'node:http'
    assert.deepEqual(process.argv.slice(2,5), ['--profile','gis-core','--patch'])
    assert.deepEqual(process.argv.slice(-5), ['--host','127.0.0.1','--port','0','--no-open'])
    assert.ok(!process.env.DEEPSEEK_API_KEY && !process.env.OTHER_SECRET)
    const headers = { 'x-api-key': process.env.GIS_SESSION_TOKEN }
    await assert.rejects(fetch(process.env.DEEPSEEK_BASE_URL + '/wrong', { headers }))
    await fetch(process.env.DEEPSEEK_BASE_URL + '/v1/messages', { headers, method:'POST' })
    console.error(process.env.GIS_SESSION_TOKEN)
    console.log('dsh web: http://127.0.0.1.evil:123/?token=invalid')
    process.on('SIGTERM', () => {})
    const web = createServer()
    web.listen(0,'127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + web.address().port + '/?token=web-auth'))
  `)
  const before = process.env.OTHER_SECRET
  process.env.OTHER_SECRET = 'hidden'
  let revoked = 0
  let host, ready
  try {
    host = supervise({ dir, ...release, config, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
      session: { token, revoke: async () => { revoked++ } }, url: 'http://127.0.0.1:' + server.address().port,
      graceMs: 75, readyMs: 3000 })
    ready = await host.ready
    assert.equal(ready.token, 'web-auth')
    assert.ok(called)
  } finally {
    if (before === undefined) delete process.env.OTHER_SECRET
    else process.env.OTHER_SECRET = before
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await host?.stop()
    await host?.stop()
  }
  assert.equal(revoked, 1)
  await assert.rejects(fetch(ready.url, { signal: AbortSignal.timeout(1000) }))
  const log = readFileSync(join(dir, 'logs', readdirSync(join(dir, 'logs'))[0]), 'utf8')
  for (const secret of [token, 'web-auth', 'hidden']) assert.ok(!log.includes(secret))
  if (process.platform !== 'win32') assert.equal(JSON.parse(log).signal, 'SIGKILL')
  assert.ok(!readdirSync(dir).some(name => name.endsWith('.yml')))
})

test('DSH exit before readiness never reports ready and discards the overlay', async t => {
  const dir = temp(t)
  const child = supervise({ dir, ...installed(t, 'process.exit(1)'), config, defaultModel: 'deepseek-flash', minBytes: 2 ** 30,
    session: { token: 'mock', revoke: async () => {} }, url: 'http://127.0.0.1:1', graceMs: 100, readyMs: 3000 })
  try { await assert.rejects(child.ready, /DSH_EXITED/) }
  finally {
    if (process.platform === 'win32') await assert.rejects(child.stop(), { code: 'CHECK_CLEANUP_LOG' })
    else await child.stop()
  }
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.yml')).length, 0)
})

const vector = 'gis-pack-vector-data'
const dev = 'gis-pack-geoai-dev'
const terrain = 'gis-pack-terrain-hydro'
const flagship = 'gis-pack-workbench-all'
const native = { skip: process.platform !== 'linux' }

async function switching(t, initial = vector) {
  const root = temp(t)
  const { release } = installed(t, switchHost, true, true)
  const provider = { credential: async () => 'fixture-private-credential', transport: assert.fail }
  const app = await testLauncher(root, false, provider)
  const id = 'maps'
  const dir = join(root, 'instances', id)
  const file = join(dir, 'pack-switch.json')
  const workspace = join(dir, 'workspace')
  const dispatch = (action, fields = {}) => app.dispatch({ action, id, ...fields })
  await dispatch('configure', { policy: { ...release, rates: { flash: { context: 100, input: 1, output: 2 } },
    budgetCap: 500, probeTimeoutMs: 1000, startupTimeoutMs: 5000 } })
  await dispatch('create', { mode: 'native', packs: [initial] })
  function flag(name) { writeFileSync(join(workspace, name), '') }
  async function poll(operationId, until = status => !['pending', 'freezing', 'stopping', 'switching', 'starting'].includes(status.state)) {
    const deadline = Date.now() + 20000
    for (;;) {
      const result = await dispatch('operation-status', { operationId })
      assert.equal(result.operationId, operationId)
      if (until(result)) return result
      assert.ok(Date.now() < deadline, 'operation stalled in ' + result.state)
      await delay(10)
    }
  }
  const journal = () => JSON.parse(readFileSync(file))
  const launches = () => readFileSync(join(workspace, 'launches'), 'utf8').trim().split('\n')
  return { app, dispatch, dir, root, release, file, flag, journal, launches, poll, provider }
}

test('signed preview compares effective packs and deferred tools without creating keys or changing settings', native, async t => {
  const { app, dispatch, dir, root, release } = await switching(t)
  try {
    const secret = 'sensitive-deployment-value'
    const deployment = join(dir, 'pack-config.json')
    writeFileSync(deployment, JSON.stringify({ 'gis-spatial-db': { secret, path: dir } }), { mode: 0o600 })
    const tree = () => readdirSync(root, { recursive: true }).sort().map(path => {
      const file = join(root, path)
      return [path, statSync(file).mtimeMs, statSync(file).isFile() && readFileSync(file)]
    })
    const before = tree()
    const preview = (packs, authorizeGeoaiDev = false) => dispatch('preview-pack-switch', { packs, authorizeGeoaiDev })
    const result = await preview([dev], true)
    assert.deepEqual(result.addedPacks, [dev])
    assert.deepEqual(result.removedPacks, [vector])
    assert.deepEqual(result.addedTools, ['geoai.run_python'])
    assert.deepEqual(result.addedDeferredTools, ['geoai.run_python'])
    assert.deepEqual(result.removedTools, ['vector.buffer'])
    assert.equal(result.runtimeRequirements.schemaVersion, 2)
    assert.deepEqual(result.runtimeRequirements.capabilities, ['core_vector_table', 'geoai_cpu', 'geoai_gpu', 'dev_authoring'])
    assert.deepEqual(result.warnings, ['WORKFLOW_APPROVALS_STALE'])
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const deploymentDigest = pack => hash({ packRevision: hash(['gis-pack-foundation', pack].sort()),
      bundleVersion: '1.2.3', releaseDigest: basename(release.directory) })
    assert.equal(result.previousDeploymentDigest, deploymentDigest(vector))
    assert.equal(result.targetDeploymentDigest, deploymentDigest(dev))
    for (const value of [secret, dir, release.directory, 'gis-context-bridge']) assert.ok(!JSON.stringify(result).includes(value))
    const scenario = await preview(['gis-pack-scenario-watershed-map'])
    assert.deepEqual(scenario.addedPacks, [terrain])
    assert.deepEqual(scenario.addedTools, ['terrain.flow'])
    assert.deepEqual((await preview([vector])).warnings, [])
    assert.deepEqual((await preview([dev])).warnings, ['DEVELOPER_GRANT_REQUIRED'])
    const conflict = await preview([dev, flagship], true)
    assert.deepEqual(conflict.mutualExclusions, [[dev, flagship]])
    assert.deepEqual(conflict.warnings, ['PACKS_MUTUALLY_EXCLUSIVE'])
    await assert.rejects(preview(['gis-pack-absent']), { code: 'PACK_SET_INVALID' })
    assert.deepEqual(tree(), before)
    writeFileSync(deployment, 'invalid JSON')
    await assert.rejects(preview([terrain]), { code: 'CHECK_SBOM_AND_COMPILER' })
    assert.deepEqual(tree().filter(([name]) => !name.endsWith('pack-config.json')),
      before.filter(([name]) => !name.endsWith('pack-config.json')))
    assert.ok(!existsSync(join(dir, 'dev-extensions')))
  } finally { await app.close() }
})

test('a busy Host stays healthy, then a held freeze allows polling and excludes competing writes', native, async t => {
  const { app, dispatch, dir, root, release, file, flag, journal, launches, poll, provider } = await switching(t)
  let operationId
  try {
    const { url } = await dispatch('start')
    const change = (packs = [terrain], authorizeGeoaiDev = false) => dispatch('switch-packs', { packs, authorizeGeoaiDev })
    await assert.rejects(change([dev]), { code: 'DEVELOPER_GRANT_REQUIRED' })
    await assert.rejects(change([dev, flagship], true), { code: 'PACKS_MUTUALLY_EXCLUSIVE' })
    await assert.rejects(change(['gis-pack-missing']), { code: 'PACK_SET_INVALID' })
    await assert.rejects(dispatch('operation-status', { operationId: '../private' }), { code: 'INVALID_OPERATION_ID' })
    assert.ok(!existsSync(file))
    flag('busy')
    const busy = await change()
    assert.equal((await poll(busy.operationId)).state, 'rejected-busy')
    assert.deepEqual(launches(), [vector])
    assert.equal(await (await fetch(url)).text(), 'open')
    rmSync(join(dir, 'workspace', 'busy'))
    flag('hold')
    const receipt = await change()
    operationId = receipt.operationId
    assert.match(operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.deepEqual(receipt, { operationId, state: 'pending' })
    assert.equal(journal().state, 'pending')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    await poll(operationId, result => result.state === 'freezing')
    while (await (await fetch(url)).text() !== 'held') assert.equal((await dispatch('operation-status', { operationId })).state, 'freezing')
    assert.deepEqual((await dispatch('status')).running, ['maps'])
    for (const action of ['stop', 'start', 'update', 'delete', 'switch-packs']) {
      await assert.rejects(dispatch(action, { packs: [terrain] }), { code: 'INSTANCE_BUSY' })
    }
    await (await fetch(url + '/release')).text()
    assert.deepEqual(await poll(operationId), { operationId, state: 'completed' })
    assert.deepEqual(launches(), [vector, terrain])
    assert.deepEqual((await dispatch('status')).instances[0].packs, [terrain])
    assert.equal(journal().cleanup.previous, 'verified')
    assert.equal(journal().target.releaseDigest, basename(release.directory))
    assert.deepEqual(journal().previous.packs, [vector])
    assert.ok(journal().timestamp > 0)
    assert.doesNotMatch(JSON.stringify(journal()), /token|credential|key|private-web|authorize|[/\\]/i)
    const log = JSON.parse(readFileSync(join(dir, 'logs', readdirSync(join(dir, 'logs'))[0])))
    assert.deepEqual(log.failures, [])
    assert.equal(log.events.at(-1), 'stopped')
  } finally { await app.close() }
  const reopened = await testLauncher(root, false, provider)
  try {
    assert.deepEqual(await reopened.dispatch({ action: 'operation-status', operationId }), { operationId, state: 'completed' })
    const interrupted = randomUUID()
    writeFileSync(file, JSON.stringify({ ...journal(), operationId: interrupted, state: 'starting', reason: root }))
    assert.deepEqual(await reopened.dispatch({ action: 'operation-status', operationId: interrupted }),
      { operationId: interrupted, state: 'manual-recovery-required', reason: 'SWITCH_INTERRUPTED' })
    await assert.rejects(reopened.dispatch({ action: 'start', id: 'maps' }), { code: 'SWITCH_INTERRUPTED' })
  } finally { await reopened.close() }
})

for (const [flags, reason, expected, initial = vector] of [
  [['exit-target'], 'TARGET_START_FAILED', [vector, terrain, vector]],
  [['bad-health'], 'TARGET_START_FAILED', [vector, terrain, vector]],
  [['exit-health'], 'TARGET_START_FAILED', [vector, terrain, vector]],
  [['dirty-target', 'exit-target'], 'CHECK_TARGET_CLEANUP', [vector, terrain]],
  [['dirty-all'], 'CHECK_PREVIOUS_CLEANUP', [vector]],
  [['exit-target'], 'DEVELOPER_GRANT_REQUIRED', [dev, terrain], dev],
  [['forge'], 'FREEZE_UNCONFIRMED', [vector]],
]) {
  test('switch from ' + initial + ' with ' + flags.join(', ') + ' reports ' + reason, native, async t => {
    const { app, dispatch, dir, flag, journal, launches, poll } = await switching(t, initial)
    const dirty = reason.startsWith('CHECK_')
    try {
      for (const name of flags) flag(name)
      await dispatch('start', { authorizeGeoaiDev: initial === dev })
      const { operationId } = await dispatch('switch-packs', { packs: [terrain] })
      const rollback = reason === 'TARGET_START_FAILED'
      const state = rollback ? 'rolled-back' : 'manual-recovery-required'
      assert.deepEqual(await poll(operationId), { operationId, state, reason })
      assert.deepEqual(launches(), expected)
      const status = await dispatch('status')
      assert.deepEqual(status.running, rollback || reason === 'FREEZE_UNCONFIRMED' ? ['maps'] : [])
      assert.deepEqual(status.instances[0].packs, [reason === 'CHECK_TARGET_CLEANUP' ? terrain : initial])
      if (rollback) {
        assert.equal(journal().cleanup.previous, 'verified')
        assert.equal(journal().cleanup.target, 'verified')
        assert.equal(readdirSync(join(dir, 'logs')).length, 2)
        assert.equal(readdirSync(dir).filter(file => file.endsWith('.doctor.json')).length, 1)
      } else if (dirty) {
        assert.deepEqual(status.cleanupFailed, ['maps'])
        assert.ok(Object.values(journal().cleanup).includes('uncertain'))
      } else if (initial === dev) {
        await assert.rejects(dispatch('start'), { code: 'DEVELOPER_GRANT_REQUIRED' })
        assert.deepEqual(launches(), expected)
      } else {
        await assert.rejects(dispatch('switch-packs', { packs: [terrain] }), { code: 'FREEZE_UNCONFIRMED' })
      }
    } finally {
      if (dirty) await assert.rejects(app.close(), { code: 'CHECK_CLEANUP_LOG' })
      else await app.close()
    }
  })
}
