/** Exercise diagnostics with the host GIS tools and task-owned fixtures. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { diagnose, formatHuman, loadEnvSpec } from './index.mjs'

const run = promisify(execFile)
const profile = 'gis-3d-survey'
const python = '/usr/bin/python3'
const bwrap = '/usr/bin/bwrap'
const linux = process.platform === 'linux'
const checks = report => Object.fromEntries(report.profiles[0].checks.map(check => [check.id, check]))

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(), 'gis-doctor-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('real host report has stable profile and executable identities', { skip: !linux }, async () => {
  const report = await diagnose({ env: {} })
  assert.equal(report.schemaVersion, 1)
  assert.deepEqual(report.profiles.map(entry => entry.name), [
    'gis-core', 'gis-terrain-hydro', 'gis-remote-sensing', 'gis-3d-survey', 'gis-dev-authoring',
  ])
  const core = checks(report)
  assert.equal(core.proc.status, 'ok')
  assert.equal(core.workerPython.resolvedRealpath, await realpath(python))
  assert.match(core.workerPython.version, /^\d+\.\d+\.\d+$/u)
  assert.match(core.workerPython.sha256, /^[a-f0-9]{64}$/u)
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
  assert.equal(report.schemaVersion, 1)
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

test('plugin config wins over environment and records both paths', { skip: !linux }, async t => {
  const dir = await fixture(t)
  const pythonPath = join(dir, 'python')
  const bwrapPath = join(dir, 'bwrap')
  await symlink(python, pythonPath)
  await symlink(bwrap, bwrapPath)
  const env = { GIS_3D_WEB_PYTHON: 'ignored-python', GIS_3D_WEB_BWRAP: bwrapPath, PATH: dir }
  const config = { profiles: { [profile]: { plugins: { 'gis-3d-web': { pythonPath } } } } }
  const result = checks(await diagnose({ profile, config, env }))
  assert.equal(result.webPython.configuredSource, 'config.profiles.gis-3d-survey.plugins.gis-3d-web.pythonPath')
  assert.equal(result.webPython.configuredPath, pythonPath)
  assert.equal(result.webPython.resolvedRealpath, await realpath(python))
  assert.equal(result.webBwrap.configuredSource, 'env.GIS_3D_WEB_BWRAP')
  assert.equal(result.webBwrap.resolvedRealpath, await realpath(bwrap))
  assert.equal(result.workerPython.configuredPath, python)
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
  assert.deepEqual([hostPython.configuredPath, workerPython.configuredPath, gpuPython.configuredPath], [host, worker, executable])
  assert.equal(gpuPython.configuredSource, 'env.GIS_GPU_PYTHON_ROOT')
  assert.equal(gpuPython.soabi, evidence.soabi)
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
