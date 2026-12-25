/** Local instance, IPC, platform adapter, shutdown and redaction checks. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, closeSync, existsSync, openSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { test } from 'node:test'
import { reap } from '../src/containers.ts'
import { doctor } from '../src/doctor.ts'
import { instances, instanceId, settings } from '../src/instances.ts'
import { launcher } from '../src/index.ts'
import { supervise } from '../src/supervisor.ts'
import { installed } from './release-fixture.mjs'

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis launcher 空间-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const config = { mode: 'native', packs: ['gis-pack-vector-data'] }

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
    run(cmd, ...args) {
      if (args.at(-1)?.includes('import sqlite3,sys') && Object.hasOwn(answers, 'sqlite3')) return answers.sqlite3
      if (args.at(-1)?.includes('from osgeo import gdal')) {
        calls.push('osgeo.gdal')
        if (Object.hasOwn(answers, 'osgeo.gdal')) return answers['osgeo.gdal']
      }
      calls.push(cmd)
      if (Object.hasOwn(answers, cmd)) return answers[cmd]
      return args[0] === 'info' ? 'linux' : 'ok'
    },
  }
}

test('Windows OCI lists missing engine and WSL2 remediation, with a working VM alternative', () => {
  const host = probes('win32', { docker: null, podman: null, 'wsl.exe': 'Ubuntu Stopped 1', 'powershell.exe': null,
    'cmdkey.exe': 'Currently stored credentials for gis-launcher-core/deepseek:\n* NONE *' })
  const result = doctor('oci', 'D:\\GIS', 1000, host)
  assert.equal(result.ready, false)
  for (const text of ['Docker Desktop', 'Podman', 'wsl --install', 'DPAPI', 'Credential Manager']) {
    assert.ok(result.checks.some(row => !row.ok && row.action.includes(text)))
  }
  assert.ok(!host.calls.includes('osgeo.gdal'))
  const healthy = doctor('oci', 'D:\\GIS', 1, probes('win32', { 'wsl.exe': 'Ubuntu Running 2', docker: null }))
  assert.equal(healthy.wsl2, true)
  assert.ok(healthy.ready)
  const generic = probes('win32', { 'powershell.exe': null, 'cmdkey.exe': 'LegacyGeneric:target=gis-launcher-core/deepseek' })
  assert.ok(doctor('oci', 'D:\\GIS', 1, generic).ready)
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
      if (command === '/usr/bin/bwrap' && args.includes('--unshare-all')) return 'gis-hardware-ok'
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
    const report = doctor('oci', '/', 10, probes(os, { docker: null, podman: null, gdal_translate: null }))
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
  const oci = doctor('oci', '/', 10, probes('linux', { gdal_translate: null }))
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
  assert.ok(doctor('oci', volume, 20, ok).ready)
  assert.ok(ok.calls.includes('security') && !ok.calls.includes('wsl.exe'))
  const bad = doctor('oci', '/', 20, probes('darwin', { security: null, docker: 'windows', podman: null }))
  assert.deepEqual(bad.checks.filter(row => !row.ok).map(row => row.name), ['keyring', 'vm'])
  assert.equal(doctor('native', volume, 20, ok).ready, false)
})

test('macOS credential lookup uses the GIS service and account with a space-containing Keychain helper path',
  { skip: process.platform === 'win32' }, t => {
    const root = temp(t)
    const helper = join(root, 'security')
    writeFileSync(helper, '#!/bin/sh\n[ "$*" = "find-generic-password -s gis-launcher-core -a deepseek -w" ] || exit 1\necho fixture\n')
    chmodSync(helper, 0o700)
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { credentials } from '${new URL('../src/credentials.ts', import.meta.url).href}'
      Object.defineProperty(process, 'platform', {value:'darwin'})
      if (await credentials(false)('flash') !== 'fixture') process.exit(1)
    `], { env: { PATH: root }, timeout: 10000 })
    assert.equal(child.status, 0)
    assert.equal(child.stdout.length, 0)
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
  assert.equal(doctor('oci', '/', 10, probes('linux', { 'osgeo.gdal': null, '/usr/bin/bwrap': null })).ready, true)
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
  assert.ok(doctor('oci', '/', 10, mac, true).checks.some(row => row.name === 'keyring' && row.required && !row.ok))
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
  finally { await child.stop() }
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.yml')).length, 0)
})
