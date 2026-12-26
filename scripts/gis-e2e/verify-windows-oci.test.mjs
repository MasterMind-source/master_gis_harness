/** Offline tests for native host paths and the Windows OCI acceptance entry point. */
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { doctor } from '../../packages/gis/launcher-core/src/doctor.ts'
import {
  capDoctorCreate, credentialCommand, doctorArgv, doctorDockerArgs, doctorPythonArgs, leftoverContainers, parsePythonVersion,
  probeOciPrerequisites, pythonEnvironment, serialBudget, verifyWalLifecycle, verifyWindowsLanes,
  windowsExitCode, windowsPending, withCredentialFixture,
} from './verify-windows-oci.mjs'

const python = String.raw`C:\Program Files\Python313\python.exe`
const pin = 'a'.repeat(64)
const docker = String.raw`C:\Program Files\Docker\docker.exe`
const host = '--host=npipe:////./pipe/dockerDesktopLinuxEngine'
const binding = [docker, host]
const runner = fileURLToPath(new URL('../../packages/gis/sandbox-runner/host/runner.py', import.meta.url))

test('launcher and host children receive the same independently pinned Python', () => {
  const input = { GIS_LAUNCHER_PYTHON: python, GIS_LAUNCHER_PYTHON_SHA256: pin }
  function trusted(path, digest) {
    assert.equal(path, python)
    assert.equal(digest, pin)
    return path
  }
  const expected = { ...input, GIS_HOST_PYTHON: python }
  assert.deepEqual(pythonEnvironment(input, trusted), expected)
  assert.deepEqual(pythonEnvironment({ ...expected, PYTHONPATH: 'ignored' }, trusted), expected)
  assert.throws(() => pythonEnvironment({ GIS_HOST_PYTHON: python }, trusted), /independently verified/u)
  assert.throws(() => pythonEnvironment({ ...input, GIS_LAUNCHER_PYTHON: 'python.exe' }, trusted))
  assert.throws(() => pythonEnvironment({ ...input, GIS_LAUNCHER_PYTHON_SHA256: 'b'.repeat(64) }, trusted))
  assert.throws(() => pythonEnvironment({ ...input, GIS_HOST_PYTHON: 'python.exe' }, trusted), /must match/u)
})

test('gis-doctor receives unquoted paths and one exact JSON argument', () => {
  const cli = String.raw`C:\GIS Checkout\packages\gis\launcher-core\lib\cli.js`
  const root = String.raw`D:\Acceptance Data\launcher`
  assert.deepEqual(doctorArgv(cli, root), [cli, root, 'gis-doctor', '{"mode":"oci"}'])
})

test('only a positive budget of at most 1 GiB and one worker are accepted', () => {
  assert.deepEqual(serialBudget(), { memoryBudgetMb: 1024, concurrency: 1, memoryBytes: 1073741824 })
  assert.equal(serialBudget(768, 1).memoryBytes, 805306368)
  for (const [memory, concurrency] of [[1025, 1], [0, 1], [1.5, 1], [NaN, 1], [Infinity, 1], ['1024', 1],
    [1024, 2], [1024, 0], [1024, '1']]) {
    assert.throws(() => serialBudget(memory, concurrency), RangeError)
  }
})

test('doctor caps RAM and swap before create and refuses unsafe probe arguments', () => {
  const args = [host, 'create', '--pull=never', '--network=none', '--memory=2147483648', '--memory-swap=2147483648']
  const capped = [host, 'create', '--pull=never', '--network=none', '--memory=1073741824', '--memory-swap=1073741824']
  assert.deepEqual(capDoctorCreate(args, 1024), capped)
  assert.deepEqual(capDoctorCreate(capped, 1024), capped)
  assert.equal(args[4], '--memory=2147483648')
  for (const invalid of [args.slice(0, -1), [...args, '--memory=1'], [...args, '--gpus=all'],
    args.slice(1), args.map(arg => arg === '--pull=never' ? '--pull=always' : arg)]) {
    assert.throws(() => capDoctorCreate(invalid, 1024))
  }
})

test('doctor records the Node hardware create separately from the bound Python helper', () => {
  const name = 'gis-hardware-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const journal = String.raw`D:\Acceptance Data\containers`
  const journaled = []
  const guard = args => doctorDockerArgs(args, binding, name => journaled.push(name), 768)
  const create = [host, 'create', '--name', name, '--pull=never', '--network=none',
    '--memory=2147483648', '--memory-swap=2147483648']
  assert.deepEqual(guard(create), [...create.slice(0, -2), '--memory=805306368', '--memory-swap=805306368'])
  for (const action of ['info', 'start', 'rm', 'ps']) assert.deepEqual(guard([host, action]), [host, action])
  assert.throws(() => guard(['--host=npipe:////./pipe/other', 'info']), /endpoint/u)
  assert.throws(() => guard([host, 'pull', 'gis-oci-cpu:v7']))
  assert.deepEqual(journaled, [name])

  const probe = ['-I', '-B', runner, '--oci-probe', 'docker', 'gis-oci-cpu']
  const wrapped = doctorPythonArgs(probe, binding, journal)
  assert.deepEqual(wrapped.slice(0, 4), ['-I', '-B', '-S', '-c'])
  assert.match(wrapped[4], /gis-oci-probe-/u)
  assert.match(wrapped[4], /argv\[1\] == host/u)
  assert.deepEqual(wrapped.slice(5), [runner, journal, ...binding, ...probe.slice(3)])
  const version = ['-I', '-B', '-S', '-c', 'import sqlite3']
  assert.equal(doctorPythonArgs(version, binding, journal), version)
})

test('ordinary OCI doctor refresh uses the Python probe journal', t => {
  const executable = realpathSync(process.execPath)
  t.mock.property(process, 'env', {
    GIS_LAUNCHER_PYTHON: executable,
    GIS_LAUNCHER_PYTHON_SHA256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
  })
  const execute = t.mock.method(childProcess, 'execFileSync', () => '{}')
  try {
    syncBuiltinESMExports()
    doctor('oci', 'D:\\GIS', 1, {
      os: 'win32', arch: 'x64', node: process.versions.node, free: () => 2048, run: () => null,
    })
  } finally {
    execute.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(execute.mock.callCount(), 1)
  const [command, args] = execute.mock.calls[0].arguments
  assert.equal(command, executable)
  const wrapped = doctorPythonArgs(args, binding, 'journal')
  assert.match(wrapped[4], /gis-oci-probe-/u)
  assert.deepEqual(wrapped.slice(5), [runner, 'journal', ...binding, '--oci-refresh', 'docker', 'gis-oci-cpu'])
})

test('cleanup detects exact owned names in Docker output with either line ending', () => {
  const task = 'gis-task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const doctor = 'gis-hardware-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const probe = 'gis-oci-probe-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  assert.deepEqual(leftoverContainers(`unrelated\r\n${task}\r\n${doctor}\r\n${probe}\r\n`, [task, doctor, probe]),
    [task, doctor, probe])
  assert.deepEqual(leftoverContainers(`unrelated\n${task}-other\n`, [task, doctor]), [])
  assert.deepEqual(leftoverContainers('', [task, doctor]), [])
})

test('OCI prerequisite commands stay on the local Linux pipe and inspect only the staged CPU image', () => {
  const env = { GIS_HOST_PYTHON: python }
  function check(outputs, expected, count) {
    const calls = []
    const result = probeOciPrerequisites(env, (command, args, inherited) => {
      assert.equal(inherited, env)
      calls.push([command, ...args])
      const output = outputs.shift()
      if (output instanceof Error) throw output
      return output
    })
    assert.deepEqual(result, expected)
    assert.deepEqual(calls, [
      [python, '-I', '-B', '-S', runner, '--oci-binding', 'docker'],
      [docker, host, 'info', '--format', '{{.OSType}}'],
      [docker, host, 'image', 'inspect', '--format', '{{.Id}}', 'gis-oci-cpu:v7'],
    ].slice(0, count))
  }
  const cliFailure = Object.assign(new Error('Unavailable'), { status: 1 })
  const limited = reason => ({ status: 'LIMITED', reason })
  check([cliFailure], limited('LOCAL_DOCKER_NPIPE_UNAVAILABLE'), 1)
  check([JSON.stringify([docker, '--host=tcp://example.test:2375'])], limited('LOCAL_DOCKER_NPIPE_UNAVAILABLE'), 1)
  check([JSON.stringify(binding), 'windows'], limited('LINUX_DAEMON_UNAVAILABLE'), 2)
  check([JSON.stringify(binding), 'linux', cliFailure], limited('CPU_IMAGE_UNAVAILABLE'), 3)
  check([JSON.stringify(binding), 'linux', 'sha256:' + pin], { binding }, 3)
})

test('credential creation is isolated and deletion follows failed readback without overwriting an existing target', async () => {
  const calls = []
  let saved
  const env = { GIS_LAUNCHER_PYTHON: python, TEMP: String.raw`D:\Acceptance Data\tmp` }
  function execute(program, args, options) {
    assert.equal(program, python)
    assert.deepEqual(args.slice(0, 4), ['-I', '-B', '-S', '-c'])
    assert.match(args[4], /CredWriteW/u)
    assert.equal(options.env, env)
    assert.equal(options.cwd, env.TEMP)
    assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore'])
    const [action, target] = args.slice(5)
    assert.match(target, /^gis-launcher-core\/windows-acceptance-[a-f0-9-]{36}$/u)
    calls.push([action, target])
    if (action === 'check') return { status: saved ? 0 : 20, signal: null }
    if (action === 'write') {
      assert.match(options.input, /^[a-f0-9-]{36}$/u)
      assert(!args.includes(options.input))
      saved = options.input
    }
    if (action === 'delete') saved = undefined
    return { status: 0, signal: null }
  }
  const call = (action, target, input) => credentialCommand(env, action, target, input, execute)
  await withCredentialFixture(call, async () => saved, async target => assert.equal(target, calls[0][1]))
  assert.deepEqual(calls.map(([action]) => action), ['check', 'write', 'delete', 'check'])
  assert.equal(new Set(calls.map(([, target]) => target)).size, 1)
  await assert.rejects(withCredentialFixture(call, async () => 'different', async () => assert.fail()), /readback/u)
  assert.deepEqual(calls.slice(4).map(([action]) => action), ['check', 'write', 'delete', 'check'])
  assert.notEqual(calls[0][1], calls[4][1])
  saved = 'existing'
  await assert.rejects(withCredentialFixture(call, async () => assert.fail(), async () => assert.fail()), /must be absent/u)
  assert.deepEqual(calls.slice(8).map(([action]) => action), ['check'])
  assert.equal(saved, 'existing')
})

test('WAL verification checks live sidecars, closes the writer and reopens the committed data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'GIS WAL #'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'test.sqlite')
  const events = []
  function open(file, readOnly, interpreter) {
    assert.equal(interpreter, python)
    events.push(readOnly ? 'open-reader' : 'open-writer')
    const db = new DatabaseSync(file, { readOnly })
    return {
      db,
      check(mode) {
        if (mode === 'wal') events.push('prepare-wal')
        else if (!readOnly && statSync(file + '-wal', { throwIfNoEntry: false })?.size > 32) events.push('check-active-wal')
        else events.push(readOnly ? 'check-reopened' : 'check-wal-mode')
      },
      close() {
        db.close()
        events.push(readOnly ? 'close-reader' : 'close-writer')
      },
    }
  }
  verifyWalLifecycle(path, python, open)
  assert.deepEqual(events, ['open-writer', 'prepare-wal', 'check-wal-mode', 'check-active-wal',
    'close-writer', 'open-reader', 'check-reopened', 'close-reader'])
})

test('native, automatic and required OCI modes report their actual coverage and exit status', async () => {
  const actions = {
    native: checks => { checks.credentialManager = true },
    probe: () => assert.fail('Native mode must not probe Docker'),
    oci: () => assert.fail('OCI prerequisites must pass before running OCI checks'),
  }
  const native = await verifyWindowsLanes('native', actions)
  assert.equal(native.native.status, 'PASS')
  assert.deepEqual(native.oci, { status: 'LIMITED', reason: 'NATIVE_MODE', checks: {} })
  assert.equal(windowsExitCode(native), 0)
  const missing = { ...actions, probe: () => ({ status: 'LIMITED', reason: 'CPU_IMAGE_UNAVAILABLE' }) }
  for (const [mode, exit] of [['auto', 0], ['require-oci', 3]]) {
    const report = await verifyWindowsLanes(mode, missing)
    assert.equal(report.outcome, 'limited')
    assert.equal(report.oci.reason, 'CPU_IMAGE_UNAVAILABLE')
    assert.equal(windowsExitCode(report), exit)
  }
  const available = { ...actions, probe: () => ({ binding }) }
  const passed = await verifyWindowsLanes('require-oci', { ...available, oci(engine, checks) {
    assert.equal(engine, binding)
    checks.workspaceWrite = true
  } })
  assert.equal(passed.oci.status, 'PASS')
  assert.equal(windowsExitCode(passed), 0)
  const failure = await verifyWindowsLanes('auto', available)
  assert.equal(failure.native.status, 'PASS')
  assert.equal(failure.oci.status, 'FAIL')
  assert.equal(windowsExitCode(failure), 1)
  const broken = await verifyWindowsLanes('auto', { ...actions, native(_checks, stage) {
    stage('storage')
    throw new Error('ACL check failed')
  } })
  assert.equal(broken.native.status, 'FAIL')
  assert.equal(broken.oci.status, 'NOT_RUN')
  assert.equal(broken.failedStage, 'storage')
  assert.equal(windowsExitCode(broken), 1)
})

test('Python version parsing accepts Windows Python 3.13+ and rejects unrelated or older output', () => {
  for (const version of ['3.13.0', '3.14.2', '4.0.0']) assert.equal(parsePythonVersion(`Python ${version}\r\n`), version)
  for (const version of ['Python 3.12.9', 'Python 3.9.20', 'Python 3.13.0rc2', 'Python 3.13', 'Python 3.13.0\nwarning', '3.13.0', '']) {
    assert.equal(parsePythonVersion(version), null)
  }
})

test('only Windows enters live verification', () => {
  assert.equal(windowsPending('win32'), null)
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(windowsPending(platform), { outcome: 'pending', platform, reason: 'WINDOWS_REQUIRED' })
  }
})

test('the CLI reports pending with exit 2 on a non-Windows host', { skip: process.platform === 'win32' }, () => {
  const script = fileURLToPath(new URL('./verify-windows-oci.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.equal(result.status, 2)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), windowsPending(process.platform))
})

test('the CLI rejects an unknown mode before checking host prerequisites', () => {
  const script = fileURLToPath(new URL('./verify-windows-oci.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--unknown'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.outcome, 'failed')
  assert.match(report.error.message, /--require-oci/u)
})

test('plain Node resolves the workspace worker from the script checkout and reports missing artifacts', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'gis worker #'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('./verify-windows-oci.mjs', import.meta.url))
  function boot(path) {
    const result = spawnSync(process.execPath, [path, '--workspace-worker', '--check'], {
      cwd, env: { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined },
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return { status: result.status, report: JSON.parse(result.stdout) }
  }
  const checkout = join(cwd, 'checkout')
  const scripts = join(checkout, 'scripts', 'gis-e2e')
  await mkdir(scripts, { recursive: true })
  const isolated = join(scripts, 'verify-windows-oci.mjs')
  await copyFile(script, isolated)
  const { status, report } = boot(isolated)
  assert.equal(status, 1)
  assert.equal(report.failedStage, 'workspace')
  assert.equal(report.error.code, 'ERR_MODULE_NOT_FOUND')
  assert.match(report.error.message, /sandbox-runner/u)
  const lib = join(checkout, 'packages', 'gis', 'sandbox-runner', 'lib')
  await mkdir(lib, { recursive: true })
  await writeFile(join(lib, 'index.js'), 'export function withSandbox() {}\n')
  assert.deepEqual(boot(isolated), { status: 0, report: {
    entry: pathToFileURL(join(lib, 'index.js')).href, ready: true,
  } })
})
