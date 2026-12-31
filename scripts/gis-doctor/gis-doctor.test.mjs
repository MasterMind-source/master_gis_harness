/** Exercise diagnostics with the host GIS tools and task-owned fixtures. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { doctor, doctorHardware } from '../../packages/gis/launcher-core/src/doctor.ts'
import { fixture as releaseFixture, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'
import { ResourceBroker } from '../../packages/gis/sandbox-runner/src/resource-broker.ts'
import { serializeDoctorReport } from './evidence-schema.mjs'
import { diagnose, formatHuman, loadEnvSpec } from './index.mjs'
import { boundedProjection, capabilityMatrix } from './matrix.mjs'

const run = promisify(execFile)
const profile = 'gis-3d-survey'
const python = '/usr/bin/python3'
const bwrap = '/usr/bin/bwrap'
const linux = process.platform === 'linux'
const checks = report => Object.fromEntries(report.profiles[0].checks.map(check => [check.id, check]))

const priorBrokerDb = process.env.GIS_RESOURCE_BROKER_DB
let brokerDir
before(async () => {
  brokerDir = await mkdtemp(join(linux ? '/var/tmp' : tmpdir(), 'gis-doctor-broker-'))
  process.env.GIS_RESOURCE_BROKER_DB = join(brokerDir, 'broker.sqlite')
})
after(async () => {
  if (priorBrokerDb === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
  else process.env.GIS_RESOURCE_BROKER_DB = priorBrokerDb
  if (brokerDir) await rm(brokerDir, { recursive: true, force: true })
})

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(), 'gis-doctor-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('real host report lists stable profiles and safe check statuses', { skip: !linux }, async () => {
  const report = await diagnose({ env: {} })
  assert.equal(report.schemaVersion, 2)
  assert.deepEqual(report.profiles.map(entry => entry.name), [
    'gis-core', 'gis-terrain-hydro', 'gis-remote-sensing', 'gis-3d-survey', 'gis-dev-authoring',
  ])
  const core = checks(report)
  assert.equal(core.proc.status, 'ok')
  assert.equal(core.qgis.required, false)
  assert.equal(core.workerPython.resolvedRealpath, undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(report) + '\n') <= 64 * 1024)
  for (const entry of report.profiles) {
    assert.equal(entry.ready, entry.checks.every(check => !check.required || check.status === 'ok'))
    for (const check of entry.checks.filter(check => check.status !== 'ok')) assert(check.reason && check.hint)
  }
  const output = formatHuman(report)
  assert.match(output, /gis-core — (ready|blocked)/u)
  assert.match(output, /Sandbox — bwrap .*userns /u)
  assert.match(output, /Python — Host Python ok .*Worker Python .*GPU Python warn/u)
  assert.match(output, /Local engines — gdal .*proj .*qgis /u)
  assert.match(report.restart, /SIGTERM.*drain.*port is free.*dsh --profile <profile>.*Authenticate.*fresh session/u)
  assert.ok(output.endsWith(report.restart))
})

test('missing optional tools degrade a ready task and host PATH cannot satisfy the worker check', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const spec = await loadEnvSpec()
  const extras = ['xpra', 'xpra-html5', 'gdal_translate']
  assert.ok(Object.values(spec.profiles).every(entry =>
    extras.every(id => entry.optional.includes(id) && !entry.required.includes(id))))
  assert.deepEqual(spec.checks.gdal_translate.paths, ['/usr/bin/gdal_translate', '/bin/gdal_translate'])
  spec.profiles.task = { required: ['workerPython'], optional: extras }
  spec.checks.workerPython = { kind: 'version', label: 'Worker Python', paths: [process.execPath] }
  for (const id of extras) spec.checks[id].paths = [join(dir, id)]
  const hostBin = join(dir, 'host-bin')
  await mkdir(hostBin)
  await writeFile(join(hostBin, 'gdal_translate'), '#!/bin/sh\necho GDAL 3.12.0\n', { mode: 0o700 })
  const report = await diagnose({ profile: 'task', spec, env: { PATH: hostBin } })
  const [task] = report.profiles
  assert.equal(report.schemaVersion, 2)
  assert.equal(task.name, 'task')
  assert.equal(task.ready, true)
  assert.equal(task.degraded, true)
  for (const id of extras) {
    const result = checks(report)[id]
    assert.equal(result.required, false)
    assert.equal(result.status, 'warn')
    assert.deepEqual([...new Set(result.remediation.map(fix => fix.platform))], ['linux', 'darwin', 'win32'])
  }
  assert.match(formatHuman(report, 'linux'), /xpra-html5 \(optional\)[\s\S]+sudo apt install xpra-html5/u)
  assert.match(checks(report).gdal_translate.hint, /QGIS worker PATH \(\/usr\/bin:\/bin\).*gdal:cliprasterbyextent.*host PATH/u)
  assert.match(formatHuman(report, 'darwin'), /gdal_translate \(optional\)[\s\S]+brew install --cask multipass/u)
  assert.match(formatHuman(report, 'win32'), /gdal_translate \(optional\)[\s\S]+wsl --install/u)
  spec.checks.workerPython.paths = [join(dir, 'missing-python')]
  const blocked = await diagnose({ profile: 'task', spec })
  assert.equal(blocked.profiles[0].ready, false)
  assert.equal(checks(blocked).workerPython.required, true)
  assert.equal(checks(blocked).workerPython.status, 'fail')
  assert.match(formatHuman(blocked), /fail Worker Python \(required\)[\s\S]+sudo dnf install python3\.14/u)
})

test('plugin config wins over environment and keeps paths private', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const pythonPath = join(dir, 'python')
  const bwrapPath = join(dir, 'bwrap')
  await symlink(python, pythonPath)
  await symlink(bwrap, bwrapPath)
  const env = { GIS_3D_WEB_PYTHON: 'ignored-python', GIS_3D_WEB_BWRAP: bwrapPath, PATH: dir }
  const config = { profiles: { [profile]: { plugins: { 'gis-3d-web': { pythonPath } } } } }
  const result = checks(await diagnose({ profile, config, env }))
  assert.equal(result.webPython.status, 'ok')
  assert.equal(result.webBwrap.status, 'ok')
  assert.ok(!JSON.stringify(result).includes(dir))
  assert.ok(!JSON.stringify(result).includes('ignored-python'))
})

test('missing and invalid overrides fail closed and leave files untouched', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const missing = join(dir, 'missing')
  const file = join(dir, 'non-executable')
  await writeFile(file, 'untouched', { mode: 0o600 })
  const report = await diagnose({
    profile, env: { GIS_BACKEND_PYTHON: file, GIS_3D_WEB_PYTHON: './python', GIS_3D_WEB_BWRAP: missing },
  })
  assert.match(formatHuman(report), /blocked.*webBwrap fail.*webUserns skip/su)
  assert.match(formatHuman(report), /fail Worker Python/u)
  const result = checks(report)
  assert.equal(result.workerPython.status, 'fail')
  assert.match(result.workerPython.reason, /EACCES/u)
  assert.match(result.webPython.reason, /normalized absolute/u)
  assert.match(result.webBwrap.reason, /ENOENT/u)
  assert.equal(result.webUserns.status, 'skip')
  assert.ok(!JSON.stringify(report).includes(dir))
  await assert.rejects(stat(missing), { code: 'ENOENT' })
  assert.equal(await readFile(file, 'utf8'), 'untouched')
})

test('rootless sandbox isolates user namespaces and enforces mount permissions', { skip: !linux }, async t => {
  const report = await diagnose({ profile, env: {} })
  assert.equal(checks(report).userns.status, 'ok', JSON.stringify(checks(report).userns))
  assert(process.getuid() !== 0)
  const dir = await fixture(t)
  const input = join(dir, 'input')
  const output = join(dir, 'output')
  await mkdir(input)
  await mkdir(output)
  const parentNamespace = await readlink('/proc/self/ns/user')
  await run(bwrap, [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--ro-bind', input, '/input', '--bind', output, '/output',
    '--', python, '-I', '-B', '-c', `
import errno, os, pathlib, sys
assert os.getuid() != 0 and os.readlink('/proc/self/ns/user') != sys.argv[1]
try:
    pathlib.Path('/input/forbidden').write_text('denied')
except OSError as error:
    assert error.errno == errno.EROFS, error
else:
    raise AssertionError('Input mount accepted a write')
pathlib.Path('/output/result').write_text('writable')
`, parentNamespace,
  ], { timeout: 5000, killSignal: 'SIGKILL' })
  assert.equal(await readFile(join(output, 'result'), 'utf8'), 'writable')
  await assert.rejects(stat(join(input, 'forbidden')), { code: 'ENOENT' })
})

test('cancellation settles the in-flight probe before returning', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const path = join(dir, 'python')
  await writeFile(path, '#!/usr/bin/sh\nprintf "%s" "$$" > "$0.pid"\nexec /usr/bin/sleep 30\n', { mode: 0o700 })
  const spec = await loadEnvSpec()
  spec.profiles.cancel = { required: ['workerPython'], optional: [] }
  const stop = new AbortController()
  const report = assert.rejects(diagnose({
    profile: 'cancel', spec, env: { GIS_BACKEND_PYTHON: path }, signal: stop.signal,
  }), { name: 'AbortError' })
  try {
    const deadline = Date.now() + 3000
    let pid
    while (!pid && Date.now() < deadline) {
      pid = await readFile(path + '.pid', 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!pid) await delay(10)
    }
    assert(pid, 'Probe did not start')
    await stat('/proc/' + pid)
    stop.abort()
    await report
    await assert.rejects(stat('/proc/' + pid), { code: 'ENOENT' })
  } finally {
    stop.abort()
    await report
  }
})

test('Python roles resolve independently and GPU rejects the wrong architecture and ABI', { skip: !linux }, async t => {
  const machine = { arm64: 'aarch64', x64: 'x86_64' }[process.arch]
  if (!machine) return t.skip('GPU builds target amd64 or arm64')
  const dir = await fixture(t)
  const host = join(dir, 'host-python')
  const worker = join(dir, 'worker-python')
  const gpu = join(dir, 'gpu')
  const gpuBin = join(gpu, 'bin')
  const executable = join(gpuBin, 'python3.12')
  await mkdir(gpuBin, { recursive: true })
  const pythonFixture = (version, release) => ({
    version, implementation: 'cpython', machine, soabi: `cpython-${release}-${machine}-linux-gnu`,
    extensionSuffix: `.cpython-${release}-${machine}-linux-gnu.so`, pythonPlatform: `linux-${machine}`,
  })
  const probe = (path, evidence) =>
    writeFile(path, `#!/bin/sh
cat <<'EOF'
${JSON.stringify(evidence)}
EOF
`, { mode: 0o700 })
  await probe(host, pythonFixture('3.11.2', '311'))
  await probe(worker, pythonFixture('3.14.1', '314'))
  const evidence = { ...pythonFixture('3.12.13', '312'), prefix: gpu }
  await probe(executable, evidence)
  const env = { GIS_HOST_PYTHON: host, GIS_BACKEND_PYTHON: worker, GIS_GPU_PYTHON_ROOT: gpu }
  const spec = await loadEnvSpec()
  spec.profiles.fixture = { required: ['hostPython', 'workerPython'], optional: ['gpuPython'] }
  const run = () => diagnose({ profile: 'fixture', spec, env })
  const report = await run()
  const { hostPython, workerPython, gpuPython } = checks(report)
  assert.deepEqual([hostPython.version, workerPython.version, gpuPython.version], ['3.11.2', '3.14.1', '3.12.13'])
  assert.ok(!JSON.stringify(report).includes(dir))
  assert.equal(gpuPython.status, 'ok')
  assert.match(formatHuman(report), /Host Python ok.*Worker Python ok.*GPU Python ok/u)
  for (const mismatch of [{ machine: 'other' }, { soabi: 'cpython-311' }]) {
    await probe(executable, { ...evidence, ...mismatch })
    const report = await run()
    assert.equal(report.profiles[0].ready, true)
    assert.equal(checks(report).gpuPython.status, 'warn')
    assert.match(checks(report).gpuPython.reason, /architecture or CPython ABI mismatch/u)
  }
  const missing = checks(await diagnose({ profile: 'fixture', spec, env: { ...env, GIS_GPU_PYTHON_ROOT: '' } }))
  assert.equal(missing.gpuPython.status, 'warn')
  assert.equal(missing.workerPython.status, 'ok')
})

const tierIds = [
  'core_vector_table', 'qgis_cartography', 'geoai_cpu', 'geoai_gpu', 'oci_sandbox', 'dev_authoring',
]
const dev = 'gis-pack-geoai-dev'
const vector = 'gis-pack-vector-data'
const cartography = 'gis-pack-cartography-pro'
const secretPath = '/private/operator/fixture-token'
const secret = 'sk-fixture-doctor-value'

function oci(engine, fields = {}) {
  return { engine, enginePath: secretPath, daemonReady: true, image: 'gis-oci-cpu:v7',
    imagePresent: true, gdalProjReady: true, reason: null, ...fields }
}

function launcherHost(os) {
  return {
    os, arch: 'x64', node: '24.18.0', free: () => 2 ** 30, python: () => process.execPath,
    run(command, ...args) {
      if (command === '/usr/bin/bwrap' && args.includes('--unshare-all')) {
        return args.includes('/usr/bin/qgis_process') ? null : 'gis-hardware-ok'
      }
      if (command === '/usr/bin/bwrap' || command === '/usr/bin/python3' || command === process.execPath
        || command === 'security' || command === 'powershell.exe') return 'ok'
      return null
    },
  }
}

test('Doctor retains all declared pack IDs in selection order with bounded tool lists', async () => {
  const names = await readdir(new URL('../../packages/gis/bundle-manifest/packs/', import.meta.url))
  const packs = names.filter(name => name.endsWith('.pack.json')).map(name => name.split('.')[0]).reverse()
  const report = capabilityMatrix({ mode: 'oci', engine: 'podman', packs: [...packs, ...packs, 'gis-pack-invalid'] })
  assert.deepEqual(report.packs, packs)
  assert.ok(report.packs.includes('gis-pack-terrain-hydro') && report.packs.includes('gis-pack-remote-sensing'))
  assert.ok(Buffer.byteLength(JSON.stringify(report)) + 1 <= 65536)
  for (const tier of Object.values(report.capabilities)) assert.ok(tier.affectedTools.length)
})

test('all tiers report readiness, affected packs and fixed guidance', () => {
  const facts = { platform: 'linux', mode: 'oci', engine: 'podman', oci: oci('podman'),
    packs: [vector, cartography, dev], coreReady: true, cpuRuntimeReady: true,
    qgisReady: true, gpuReady: true, authoringAuthorized: true }
  const report = capabilityMatrix(facts)
  assert.equal(report.schemaVersion, 2)
  assert.equal(report.ready, true)
  assert.equal(report.degraded, false)
  assert.deepEqual(Object.keys(report.capabilities), tierIds)
  for (const capability of Object.values(report.capabilities)) {
    assert.equal(capability.status, 'ready')
    assert.ok(capability.affectedPacks.length > 0)
    assert.ok(capability.affectedTools.length > 0)
    assert.equal(capability.reason.code, 'READY')
    assert.ok(capability.reason.message)
    assert.ok(capability.remediation)
  }
  const unauthorized = capabilityMatrix({ ...facts, authoringAuthorized: false })
  assert.equal(unauthorized.capabilities.dev_authoring.reason.code, 'DEV_AUTHORIZATION_REQUIRED')
  const flagship = capabilityMatrix({ ...facts, packs: [...facts.packs, 'gis-pack-workbench-all'] })
  assert.equal(flagship.capabilities.dev_authoring.status, 'blocked')
})

test('launch check keeps the core ready when QGIS and GPU are missing', () => {
  const report = doctor('native', '/', 1, launcherHost('linux'), true, {
    engine: 'podman', packs: [vector, cartography, dev], authoringAuthorized: true, forLaunch: true,
  })
  assert.equal(report.engine, 'podman')
  assert.ok(report.packs.includes(cartography))
  assert.equal(report.ready, true)
  assert.equal(report.capabilities.core_vector_table.status, 'ready')
  assert.equal(report.capabilities.qgis_cartography.status, 'degraded')
  assert.equal(report.capabilities.geoai_gpu.status, 'degraded')
  assert.equal(report.capabilities.geoai_cpu.status, 'ready')
  assert.equal(report.capabilities.dev_authoring.status, 'ready')
  const vectorOnly = doctor('native', '/', 1, launcherHost('linux'), true, { packs: [vector], forLaunch: true })
  for (const id of ['qgis_cartography', 'geoai_cpu', 'geoai_gpu', 'dev_authoring']) {
    assert.equal(vectorOnly.capabilities[id].reason.code, 'PACK_NOT_SELECTED')
  }
  assert.equal(vectorOnly.ready, true)
})

test('trusted launcher pins and can import the Linux Docker GPU fallback', { skip: !linux }, async t => {
  const { root } = releaseFixture(t)
  const trusted = join(root, 'trusted')
  await run(process.execPath, [signer, 'release-build', trusted, join(root, 'publisher.key')])
  const { files } = JSON.parse(await readFile(join(trusted, 'launcher.json'), 'utf8'))
  const helpers = 'packages/gis/sandbox-runner/host'
  for (const name of ['gpu_device.py', 'thread_env.py', 'files.py']) {
    const path = `${helpers}/${name}`
    const bytes = await readFile(join(trusted, path))
    assert.equal(files[path], createHash('sha256').update(bytes).digest('hex'))
  }
  await run(python, ['-I', '-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from gpu_device import GPU_IMAGE, Nvidia, device_uuid, devices
`, join(trusted, helpers)])
})

for (const [scenario, attempts, ready] of [
  ['working Docker GPU runtime', ['runtime'], true],
  ['Docker rejects the GPU request but direct UUID passthrough works', ['runtime', 'direct'], true],
  ['missing GPU', [], false],
  ['missing or untrusted image', ['runtime', 'direct'], false],
  ['missing driver', ['runtime', 'direct'], false],
  ['CUDA smoke test fails on both paths', ['runtime', 'direct'], false],
]) {
  test(`OCI Doctor reports GPU readiness with ${scenario}`, async t => {
    const root = await fixture(t)
    const previous = process.env.GIS_RESOURCE_BROKER_DB
    process.env.GIS_RESOURCE_BROKER_DB = join(root, 'absent-broker.sqlite')
    t.after(() => {
      if (previous === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previous
    })
    const observation = oci('docker', { engineArgs: ['--context=fixture'] })
    const uuid = 'GPU-12345678-1234-1234-1234-123456789abc'
    const pin = 'sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8'
    const cpuId = 'a'.repeat(64)
    const gpuId = 'b'.repeat(64)
    const seen = []
    const host = launcherHost('linux')
    const runHost = host.run
    host.run = (command, ...args) => {
      if (command === 'nvidia-smi') {
        return scenario === 'missing GPU' ? null : `${uuid}, ${secret}, 8188, 7764, N/A, 8.9`
      }
      const direct = command === host.python() && args[2] === '-c'
      if (!direct && command !== observation.enginePath) return runHost(command, ...args)
      if (direct) {
        assert.deepEqual(args.slice(0, 3), ['-I', '-B', '-c'])
        assert.equal(args[5], observation.enginePath)
        args = args.slice(6)
      }
      const [context, verb, ...flags] = args
      assert.equal(context, observation.engineArgs[0])
      switch (verb) {
        case 'info': return 'linux'
        case 'create':
          if (flags.includes('gis-oci-cpu:v7')) return cpuId
          seen.push(direct ? 'direct' : 'runtime')
          for (const required of [pin, '--pull=never', '--network=none', '--read-only', `--gpus=device=${uuid}`]) {
            assert.ok(flags.includes(required))
          }
          return scenario === 'missing or untrusted image' || (direct && scenario === 'missing driver') ? null : gpuId
        case 'start':
          if (flags.includes(cpuId)) return 'gis-hardware-ok'
          return scenario === 'working Docker GPU runtime'
            || (seen.at(-1) === 'direct' && scenario.startsWith('Docker rejects')) ? '[7764,8188]' : null
        case 'rm': return 'removed'
        default: assert.fail(`Unexpected OCI probe command: ${verb}`)
      }
    }

    const config = { mode: 'oci', engine: 'docker', packs: [dev], authorizeGeoaiDev: true }
    const launcher = doctor('oci', root, 1, host, true, {
      ...config, probe: () => observation, authoringAuthorized: true,
    })
    const cli = await diagnose({ profile: 'gis-dev-authoring', config, probeOci: () => observation,
      probeGpu: (engine, evidence) => doctorHardware('oci', engine, evidence, true, host).backends.cuda.runnableInSandbox })
    assert.deepEqual(seen, [...attempts, ...attempts])
    for (const report of [launcher, cli]) {
      assert.equal(report.schemaVersion, 2)
      assert.deepEqual(Object.keys(report.capabilities), tierIds)
      assert.equal(report.capabilities.oci_sandbox.reason.code, 'READY')
      assert.equal(report.capabilities.geoai_gpu.status, ready ? 'ready' : 'degraded')
      assert.equal(report.capabilities.geoai_gpu.reason.code, ready ? 'READY' : 'GPU_WORKER_UNAVAILABLE')
      const payload = JSON.stringify(report)
      assert.ok(Buffer.byteLength(payload) + 1 <= 65536)
      for (const hidden of [secret, secretPath, uuid]) assert.ok(!payload.includes(hidden))
    }
  })
}

for (const os of ['darwin', 'win32']) {
  test(`${os} launch requires an offline CPU probe on the selected OCI engine`, async () => {
    const workspace = secretPath + '/workspace'
    const host = launcherHost(os)
    const seen = []
    const options = { engine: 'podman', packs: [vector], workspace, probe(engine, image, root) {
      seen.push([engine, image, root])
      return oci(engine, { daemonReady: false, reason: 'OCI_ENGINE_MISSING' })
    } }
    const report = doctor('oci', secretPath, 1, host, false, options)
    assert.equal(report.ready, false)
    assert.equal(report.capabilities.core_vector_table.status, 'blocked')
    assert.equal(report.capabilities.oci_sandbox.reason.code, 'OCI_ENGINE_MISSING')
    assert.throws(() => doctor('oci', secretPath, 1, host, false, { ...options, forLaunch: true }),
      { code: 'OCI_ENGINE_MISSING' })
    assert.deepEqual(seen, Array.from({ length: 2 }, () => ['podman', 'gis-oci-cpu', workspace]))
    assert.throws(() => doctor('native', secretPath, 1, host, false, { forLaunch: true }), { code: 'USE_OCI' })
    for (const wrong of [oci('docker'), oci('podman', { imagePresent: false }), oci('podman', { gdalProjReady: false })]) {
      assert.throws(() => doctor('oci', secretPath, 1, host, false, { ...options, forLaunch: true, probe: () => wrong }),
        { code: 'OCI_PROBE_FAILED' })
    }
    const healthy = doctor('oci', secretPath, 1, host, false, {
      ...options, forLaunch: true, probe: () => oci('podman'),
      ...(os === 'win32' && { credential: { backend: 'credential-manager', status: 'configured' } }),
    })
    assert.equal(healthy.ready, true)
    assert.equal(healthy.capabilities.oci_sandbox.status, 'ready')
    assert.equal(healthy.engines.find(row => row.engine === 'docker').ready, false)
    assert.ok(!JSON.stringify(healthy).includes(secretPath))
    const cli = await diagnose({ platform: os, profile: 'gis-core', config: { engine: 'podman' }, probeOci: options.probe })
    assert.equal(cli.profiles[0].ready, false)
    assert.deepEqual(cli.capabilities.oci_sandbox, report.capabilities.oci_sandbox)
  })
}

test('probe paths, arbitrary reasons, credentials and native remediation never enter the projection', async () => {
  const credential = { status: 'missing', backend: 'keychain', remediation: secret, key: secret }
  const response = oci('podman', { gdalProjReady: false, reason: secret + ' ' + secretPath })
  const config = { engine: 'podman', checkCredential: true, packs: [vector] }
  let queried = 0
  const opts = { profile: 'gis-core', platform: 'darwin', probeOci: () => response,
    probeCredential: () => { queried++; return credential } }
  const report = await diagnose({ ...opts, config })
  const launcher = doctor('oci', secretPath, 1, launcherHost('darwin'), false,
    { ...config, probe: () => response, credential })
  for (const candidate of [report, launcher]) {
    assert.deepEqual(candidate.credential, { status: 'missing', backend: 'keychain' })
    assert.equal(candidate.capabilities.oci_sandbox.reason.code, 'OCI_PROBE_FAILED')
    assert.ok(candidate.capabilities.oci_sandbox.remediation.includes('selected engine'))
    assert.ok(!JSON.stringify(candidate).includes(secret))
    assert.ok(!JSON.stringify(candidate).includes(secretPath))
  }
  await diagnose({ ...opts, config: { ...config, checkCredential: false } })
  assert.equal(queried, 1)
})

test('JSON cap counts UTF-8 and newline and preserves mandatory readiness', () => {
  const required = capabilityMatrix({
    platform: 'win32', mode: 'oci', engine: 'docker', coreReady: false, cpuRuntimeReady: false,
    oci: oci('docker', { imagePresent: false, reason: 'OCI_IMAGE_UNAVAILABLE' }),
  })
  const empty = { ...required, detail: '' }
  const available = 64 * 1024 - Buffer.byteLength(JSON.stringify(empty) + '\n')
  const exact = boundedProjection(required, { detail: 'x'.repeat(available) })
  assert.equal(Buffer.byteLength(serializeDoctorReport(exact)), 64 * 1024)
  assert.throws(() => serializeDoctorReport({ ...exact, detail: exact.detail + '界' }), /64 KiB/u)
  const truncated = boundedProjection(required, { detail: '界'.repeat(Math.floor(available / 3) + 1) })
  assert.deepEqual(truncated, { ...required, truncated: true })
  assert.equal(truncated.capabilities.oci_sandbox.reason.code, 'OCI_IMAGE_UNAVAILABLE')
  assert.throws(() => boundedProjection({ ...required, mandatory: '界'.repeat(32 * 1024) }), /64 KiB/u)
})

test('CLI retains its flags and ready, blocked and invalid exit codes', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const spec = await loadEnvSpec()
  spec.profiles = { task: { required: ['workerPython'], optional: [] } }
  spec.checks.workerPython = { kind: 'version', paths: [process.execPath], config: ['pythonPath'] }
  const specPath = join(dir, 'spec.json')
  await writeFile(specPath, JSON.stringify(spec))
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const path = join(dir, 'broker.sqlite')
  const invoke = (...options) => run(process.execPath, [cli, '--profile', 'task', '--env-spec', specPath, ...options],
    { env: { PATH: process.env.PATH, TMPDIR: '/var/tmp', GIS_RESOURCE_BROKER_DB: path } })
  const { stdout } = await invoke('--json')
  const missing = JSON.parse(stdout)
  assert.equal(missing.schemaVersion, 2)
  assert.equal(missing.profiles[0].ready, true)
  assert.deepEqual(missing.broker, { status: 'uninitialized', active: 0, quarantined: 0, availableRamMiB: null,
    lockedRamMiB: 0, totalRamMiB: null, stale: 0, orphaned: 0 })
  assert.deepEqual(await readdir(dir), ['spec.json'])
  assert.ok(Buffer.byteLength(stdout) <= 64 * 1024)
  await assert.rejects(invoke('--json', '--config', JSON.stringify({ pythonPath: join(dir, secret) })), error => {
    assert.equal(error.code, 1)
    assert.equal(JSON.parse(error.stdout).profiles[0].ready, false)
    assert.ok(!error.stdout.includes(dir))
    assert.ok(!error.stdout.includes(secret))
    return true
  })
  const human = await invoke('--human')
  assert.match(human.stdout, /core_vector_table/u)
  await assert.rejects(invoke('--config', join(dir, secret)), error => {
    assert.equal(error.code, 2)
    assert.ok(!error.stderr.includes(secret))
    return true
  })

  await writeFile(path, 'invalid database')
  const unreadable = JSON.parse((await invoke('--json')).stdout)
  assert.equal(unreadable.ready, true)
  assert.deepEqual(unreadable.broker, { status: 'read_error', active: null, quarantined: null, availableRamMiB: null,
    lockedRamMiB: null, totalRamMiB: null, stale: null, orphaned: null })
  assert.equal(await readFile(path, 'utf8'), 'invalid database')
  await rm(path)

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
      db.prepare('UPDATE resource_leases SET state = ?, reconcile_state = ?, ram_mib = ?, heartbeat_at = 0')
        .run(state, state === 'quarantined' ? 'pending' : null, Number.MAX_SAFE_INTEGER)
    } finally {
      db.close()
    }
    const names = (await readdir(dir)).sort()
    const files = await Promise.all(names.map(name => readFile(join(dir, name))))
    await assert.rejects(invoke('--json'), error => {
      assert.equal(error.code, 1)
      assert.ok(Buffer.byteLength(error.stdout) <= 64 * 1024)
      const report = JSON.parse(error.stdout)
      assert.equal(report.ready, false)
      assert.equal(report.profiles[0].ready, false)
      assert.equal(report.profiles[0].checks[0].status, 'ok')
      assert.deepEqual(report.broker, { status, active: 1, quarantined: Number(state === 'quarantined'),
        availableRamMiB: 0, lockedRamMiB: Number.MAX_SAFE_INTEGER, totalRamMiB: report.broker.totalRamMiB,
        stale: Number(state === 'reserved'), orphaned: 0 })
      assert.ok(Number.isSafeInteger(report.broker.totalRamMiB))
      assert.equal(report.capabilities.core_vector_table.status, 'blocked')
      assert.equal(report.capabilities.core_vector_table.reason.code, code)
      assert.match(report.capabilities.core_vector_table.remediation, /docs\/gis\/operations\.zh\.md#recover-broker-leases/u)
      assert.ok(!error.stdout.includes(path))
      return true
    })
    await assert.rejects(invoke('--human'), { code: 1, stdout: /Broker — (?:busy|quarantine_blocked).*0 MiB available/u })
    assert.deepEqual((await readdir(dir)).sort(), names)
    assert.deepEqual(await Promise.all(names.map(name => readFile(join(dir, name)))), files)
  }
})

test('an OCI CLI report uses the selected engine GPU evidence', async () => {
  const cpuProbe = oci('podman')
  const report = await diagnose({
    platform: 'darwin', profile: 'gis-dev-authoring',
    config: { engine: 'podman', packs: [dev], authorizeGeoaiDev: true },
    probeOci(engine) { assert.equal(engine, 'podman'); return cpuProbe },
    probeGpu(engine, evidence) {
      assert.equal(engine, 'podman')
      assert.equal(evidence, cpuProbe)
      return true
    },
  })
  for (const id of ['core_vector_table', 'geoai_cpu', 'geoai_gpu', 'oci_sandbox', 'dev_authoring']) {
    assert.equal(report.capabilities[id].status, 'ready')
  }
})

test('oversized profile check detail is omitted from the emitted report', { skip: !linux }, async () => {
  const spec = await loadEnvSpec()
  const ids = Array.from({ length: 400 }, (_, index) => 'extra' + index)
  spec.profiles = { task: { required: [], optional: ids } }
  spec.checks = Object.fromEntries(ids.map(id => [id, { kind: 'version', dependency: 'absent' }]))
  const report = await diagnose({ profile: 'task', spec, env: {} })
  assert.equal(report.truncated, true)
  assert.deepEqual(report.profiles, [{ name: 'task', ready: true, degraded: true }])
  assert.deepEqual(Object.keys(report.capabilities), tierIds)
  for (const capability of Object.values(report.capabilities)) assert.ok(capability.reason.message)
  assert.ok(Buffer.byteLength(JSON.stringify(report) + '\n') <= 64 * 1024)
})

test('child stderr cannot become a check reason or a remediation field', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const executable = join(dir, 'probe')
  await writeFile(executable, `#!/bin/sh\necho '${secret} ${secretPath}' >&2\nexit 1\n`, { mode: 0o700 })
  const spec = await loadEnvSpec()
  spec.profiles = { task: { required: ['workerPython'], optional: [] } }
  spec.checks.workerPython = { kind: 'version', paths: [executable], hint: secret, label: secret }
  const report = await diagnose({ profile: 'task', spec, env: {} })
  assert.equal(report.profiles[0].ready, false)
  assert.equal(checks(report).workerPython.reason, 'Probe command failed')
  for (const output of [JSON.stringify(report), formatHuman(report)]) {
    assert.ok(!output.includes(dir))
    assert.ok(!output.includes(secret))
    assert.ok(!output.includes(secretPath))
  }
})
