/**
 * Run with built GIS artifacts, a canonical GIS_LAUNCHER_PYTHON (Windows Python 3.13+)
 * and its independently verified GIS_LAUNCHER_PYTHON_SHA256. GIS_HOST_PYTHON uses the same executable.
 * Use --native for CI, --auto (the default) to probe for OCI, or --require-oci for full acceptance.
 * Exit 0 accepts passing native checks with OCI PASS or LIMITED. Exit 1 means failure,
 * exit 2 means Windows is required, and exit 3 means --require-oci could not run the OCI checks.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { release, tmpdir } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const cliPath = join(repo, 'packages/gis/launcher-core/lib/cli.js')
const launcherTypes = new URL('../../packages/gis/launcher-core/lib/types/', import.meta.url)
const runnerUrl = pathToFileURL(join(repo, 'packages/gis/sandbox-runner/lib/index.js'))
const runnerPath = join(repo, 'packages/gis/sandbox-runner/host/runner.py')
const scriptPath = fileURLToPath(import.meta.url)
const MiB = 2 ** 20
const docker = 'docker'
const cpuImage = 'gis-oci-cpu:v7'
const outputName = 'workspace-receipt.bin'
const hardwareContainer = /^gis-hardware-[a-f0-9-]{36}$/u
const pythonContainer = /^gis-oci-probe-[a-f0-9]{32}$/u
const workspaceContainer = /^gis-task-[a-f0-9]{32}$/u
const localHost = /^--host=npipe:\/{4}\.\/pipe\/[\w.-]+$/iu
const credentialPrefix = 'gis-launcher-core/windows-acceptance-'

/** Preserve the launcher CLI's single JSON argument even when either path contains spaces. */
export function doctorArgv(cli, root) {
  return [cli, root, 'gis-doctor', JSON.stringify({ mode: 'oci' })]
}

/** Resolve the only admitted parallelism and the hard 1 GiB limit in bytes. */
export function serialBudget(memoryBudgetMb = 1024, concurrency = 1) {
  if (!Number.isInteger(memoryBudgetMb) || memoryBudgetMb < 1 || memoryBudgetMb > 1024 || concurrency !== 1) {
    throw new RangeError('Windows OCI acceptance requires one worker with a positive memory limit of at most 1024 MiB.')
  }
  return { memoryBudgetMb, concurrency, memoryBytes: memoryBudgetMb * MiB }
}

/** Bound both Docker limits on the launcher's built-in hardware probe before it can create a container. */
export function capDoctorCreate(args, memoryBudgetMb) {
  const { memoryBytes } = serialBudget(memoryBudgetMb)
  assert.match(args[0], localHost)
  assert.equal(args[1], 'create')
  assert(args.includes('--pull=never') && args.includes('--network=none'))
  assert(!args.some(arg => /^--(?:gpus|device)(?:=|$)/u.test(arg)), 'Expected a CPU-only hardware probe')
  let capped = [...args]
  for (const option of ['--memory', '--memory-swap']) {
    const matches = capped.filter(arg => arg === option || arg.startsWith(option + '='))
    assert.equal(matches.length, 1, `Expected one ${option} limit in the hardware probe`)
    const bytes = Number(matches[0].slice(option.length + 1))
    assert(Number.isSafeInteger(bytes) && bytes > 0, `Invalid ${option} limit in the hardware probe`)
    capped = capped.map(arg => arg === matches[0] ? `${option}=${Math.min(bytes, memoryBytes)}` : arg)
  }
  return capped
}

/** Accept a final Python 3.13+ version from the host interpreter's version line. */
export function parsePythonVersion(output) {
  const match = /^Python ([0-9]+)\.([0-9]+)\.([0-9]+)$/u.exec(output.trim())
  if (!match) return null
  const version = match.slice(1).map(Number)
  if (!version.every(Number.isSafeInteger) || version[0] < 3 || (version[0] === 3 && version[1] < 13)) return null
  return version.join('.')
}

/** Return running or stopped containers that match the exact names reserved by this run. */
export function leftoverContainers(psOutput, ownedNames) {
  const owned = new Set(ownedNames)
  return psOutput.split(/\r?\n/u).map(line => line.trim()).filter(name => owned.has(name))
}

/** Return a deferred result without probing dependencies when the host is outside the Windows lane. */
export function windowsPending(platform) {
  return platform === 'win32' ? null : { outcome: 'pending', platform, reason: 'WINDOWS_REQUIRED' }
}

/** Record and cap the Node hardware probe while preserving its verified Docker host prefix. */
export function doctorDockerArgs(args, binding, journalName, memoryBudgetMb) {
  if (args.length === 1 && args[0] === '--version') return args
  assert.equal(args[0], binding[1], 'Unexpected doctor Docker endpoint')
  if (args[1] === 'create') {
    const name = args[args.indexOf('--name') + 1]
    assert.match(name, hardwareContainer)
    const capped = capDoctorCreate(args, memoryBudgetMb)
    journalName(name)
    return capped
  }
  assert(['info', 'start', 'rm', 'ps'].includes(args[1]), 'Unexpected doctor Docker command')
  return args
}

const journalPythonProbe = String.raw`
import os, re, runpy, subprocess, sys
runner, journal, binary, host, *args = sys.argv[1:]
run = subprocess.run
def journaled(argv, *args, **kwargs):
    assert os.path.normcase(argv[0]) == os.path.normcase(binary)
    if argv[1:] != ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']:
        assert argv[1] == host
        if argv[2] == 'create':
            name = argv[argv.index('--name') + 1]
            assert re.fullmatch(r'gis-oci-probe-[a-f0-9]{32}', name)
            assert {'--pull=never', '--network=none', '--memory=256m'} <= set(argv)
            with open(journal, 'a', encoding='ascii') as report:
                report.write(name + '\n')
    return run(argv, *args, **kwargs)
subprocess.run = journaled
sys.argv = [runner, *args]
runpy.run_path(runner, run_name='__main__')`

/** Add probe ownership recording to the Python runner without replacing its result. */
export function doctorPythonArgs(args, binding, journal) {
  const action = args[3]
  if (args[2] !== runnerPath || !['--oci-probe', '--oci-refresh'].includes(action)) return args
  assert.deepEqual(args, ['-I', '-B', runnerPath, action, docker, 'gis-oci-cpu'])
  return ['-I', '-B', '-S', '-c', journalPythonProbe, runnerPath, journal, ...binding, ...args.slice(3)]
}

function installDoctorGuard(journal, memoryBudgetMb, binding, target) {
  const child = createRequire(import.meta.url)('node:child_process')
  const { spawnSync: spawn, execFileSync: exec, spawn: spawnAsync } = child
  const python = process.env.GIS_LAUNCHER_PYTHON
  child.spawnSync = (command, args, options) => {
    const executable = win32.basename(command).toLowerCase().replace(/\.exe$/u, '')
    if (['podman', 'nvidia-smi'].includes(executable)) return { status: 1, stdout: '' }
    if (executable !== docker) return spawn(command, args, options)
    const guarded = doctorDockerArgs(args, binding, name => appendFileSync(journal, name + '\n'), memoryBudgetMb)
    const result = spawn(binding[0], guarded, options)
    if (args[1] === 'start' && result.status === 0 && String(result.stdout).trim() === 'gis-hardware-ok') {
      appendFileSync(journal + '.hardware-ok', '1')
    }
    return result
  }
  child.execFileSync = (command, args, options) =>
    exec(command, command === python ? doctorPythonArgs(args, binding, journal) : args, options)
  child.spawn = (command, args, options) => {
    if (command === python && args.at(-1) === 'gis-launcher-core/deepseek') {
      assert.equal(args.at(-2), 'read')
      args = [...args.slice(0, -1), target]
    }
    return spawnAsync(command, args, options)
  }
  syncBuiltinESMExports()
}

function run(command, args, env, timeout = 15_000) {
  return execFileSync(command, args, { env, cwd: env.TEMP, timeout, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MiB }).trim()
}

/** Forward only the authenticated interpreter and its deployment digest to GIS children. */
export function pythonEnvironment(source, trustedPython) {
  const { GIS_LAUNCHER_PYTHON: path, GIS_LAUNCHER_PYTHON_SHA256: digest, GIS_HOST_PYTHON: host } = source
  assert(path && digest, 'Set GIS_LAUNCHER_PYTHON and its independently verified GIS_LAUNCHER_PYTHON_SHA256')
  const python = trustedPython(path, digest)
  assert(host === undefined || host === python, 'GIS_HOST_PYTHON must match the trusted launcher Python')
  return { GIS_LAUNCHER_PYTHON: python, GIS_LAUNCHER_PYTHON_SHA256: digest, GIS_HOST_PYTHON: python }
}

async function isolatedEnvironment(root, python) {
  const env = {}
  for (const name of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ProgramFiles']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    env[name] = join(root, name.toLowerCase())
    await mkdir(env[name], { mode: 0o700 })
  }
  return { ...env, ...python, GIS_SANDBOX_MODE: 'L1_OCI', GIS_OCI_ENGINE: docker,
    GIS_RESOURCE_BROKER_DB: join(root, 'broker', 'broker.sqlite') }
}

const credentialAccess = `import ctypes as c, sys
from ctypes import wintypes as w
class Credential(c.Structure):
    _fields_ = [('flags',w.DWORD), ('kind',w.DWORD), ('target',w.LPWSTR), ('comment',w.LPWSTR),
                ('modified',w.FILETIME), ('size',w.DWORD), ('blob',c.c_void_p), ('persist',w.DWORD),
                ('count',w.DWORD), ('attrs',c.c_void_p), ('alias',w.LPWSTR), ('name',w.LPWSTR)]
api = c.WinDLL('advapi32.dll', use_last_error=True, winmode=0x800)
pointer = c.POINTER(Credential)
api.CredReadW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(pointer)]
api.CredWriteW.argtypes = [pointer, w.DWORD]
api.CredDeleteW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD]
api.CredFree.argtypes = [c.c_void_p]
api.CredFree.restype = None
action, target = sys.argv[1:]
generic, session, missing = 1, 1, 1168
def status():
    entry = pointer()
    if api.CredReadW(target, generic, 0, c.byref(entry)):
        api.CredFree(entry)
        return 0
    return 20 if c.get_last_error() == missing else 1
if action == 'write':
    if status() != 20:
        sys.exit(21)
    blob = c.create_string_buffer(sys.stdin.buffer.read().decode('ascii').encode('utf-16-le'))
    entry = Credential(0, generic, target, None, w.FILETIME(), len(blob)-1, c.addressof(blob), session, 0, None, None, 'dummy')
    sys.exit(0 if api.CredWriteW(c.byref(entry), 0) else 1)
if action == 'delete':
    sys.exit(0 if api.CredDeleteW(target, generic, 0) else 1)
sys.exit(status())`

/** Exercise only a fresh generic credential and confirm its deletion after use. */
export async function withCredentialFixture(call, read, use) {
  const target = credentialPrefix + randomUUID()
  const dummy = randomUUID()
  assert.equal(call('check', target), 20, 'Temporary Credential Manager target must be absent')
  assert.equal(call('write', target, dummy), 0, `Credential Manager fixture write could not be confirmed for ${target}`)
  try {
    assert(await read(target) === dummy, 'Credential Manager fixture readback differed')
    await use(target)
  } finally {
    assert.equal(call('delete', target), 0, `Inspect Credential Manager fixture ${target} before retrying`)
    assert.equal(call('check', target), 20, `Credential Manager fixture ${target} deletion is unverified`)
  }
}

/** Execute a bounded Credential Manager fixture operation with the trusted interpreter. */
export function credentialCommand(env, action, target, input, execute = spawnSync) {
  const result = execute(env.GIS_LAUNCHER_PYTHON, ['-I', '-B', '-S', '-c', credentialAccess, action, target], {
    input: input ?? '', env, cwd: env.TEMP, windowsHide: true, timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'],
  })
  assert.equal(result.signal, null, `Credential Manager ${action} did not exit cleanly for ${target}`)
  assert.ifError(result.error)
  return result.status
}

function failureDetails(error) {
  const details = { message: String(error?.message ?? error).slice(0, 4096) }
  if (error?.code !== undefined) details.code = error.code
  if (error?.cause !== undefined) details.cause = String(error.cause).slice(0, 4096)
  if (error?.stdout) details.stdout = String(error.stdout).trim().slice(0, 4096)
  if (error?.stderr) details.stderr = String(error.stderr).trim().slice(0, 4096)
  return details
}

/** Inspect the runner's local Docker binding and pinned tag before running any containers. */
export function probeOciPrerequisites(env, execute = run) {
  let reason = 'LOCAL_DOCKER_NPIPE_UNAVAILABLE'
  const limited = () => ({ status: 'LIMITED', reason })
  try {
    const binding = JSON.parse(execute(env.GIS_HOST_PYTHON, ['-I', '-B', '-S', runnerPath, '--oci-binding', docker], env))
    if (!Array.isArray(binding) || binding.length !== 2 || typeof binding[0] !== 'string'
      || !win32.isAbsolute(binding[0]) || !localHost.test(binding[1])) {
      return limited()
    }
    const [cli, host] = binding
    reason = 'LINUX_DAEMON_UNAVAILABLE'
    if (execute(cli, [host, 'info', '--format', '{{.OSType}}'], env) !== 'linux') return limited()
    reason = 'CPU_IMAGE_UNAVAILABLE'
    const id = execute(cli, [host, 'image', 'inspect', '--format', '{{.Id}}', cpuImage], env)
    if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(id)) return limited()
    return { binding }
  } catch (error) {
    if (Number.isInteger(error.status) || ['ENOENT', 'ETIMEDOUT'].includes(error.code)) return limited()
    throw error
  }
}

/** Create, inspect and reopen a WAL database through the same private NTFS API as the broker. */
export function verifyWalLifecycle(path, python, openResourceDatabase) {
  const writer = openResourceDatabase(path, false, python)
  try {
    assert.equal(writer.db.prepare('PRAGMA locking_mode=NORMAL').get().locking_mode, 'normal')
    writer.check('wal')
    assert.equal(writer.db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal')
    writer.check()
    writer.db.exec(`PRAGMA wal_autocheckpoint=0;
      BEGIN; CREATE TABLE acceptance (marker TEXT NOT NULL);
      INSERT INTO acceptance VALUES ('windows-wal'); COMMIT;`)
    // Shared WAL mode creates both sidecars. The pin checks their ACLs while the writer is open.
    assert(statSync(path + '-wal').size > 32, 'Expected committed frames in the active WAL')
    assert(statSync(path + '-shm').size > 0, 'Expected the active WAL shared-memory file')
    writer.check()
    assert.equal(writer.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0)
  } finally {
    writer.close()
  }
  const reader = openResourceDatabase(path, true, python)
  try {
    assert.equal(reader.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    assert.equal(reader.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(reader.db.prepare('SELECT marker FROM acceptance').all().map(row => row.marker), ['windows-wal'])
    reader.check()
  } finally {
    reader.close()
  }
}

async function workspaceTransaction(root, journal, memoryBudgetMb) {
  const { withSandbox } = await import(runnerUrl.href)
  assert.equal(typeof withSandbox, 'function')
  if (root === '--check') {
    console.log(JSON.stringify({ entry: runnerUrl.href, ready: true }))
    return
  }
  const { memoryBytes } = serialBudget(memoryBudgetMb)
  const workspace = join(root, 'workspace')
  const worker = join(root, 'write-receipt.py')
  await mkdir(workspace)
  await writeFile(worker, `import json, sys\nfrom pathlib import Path\nPath('/output/${outputName}').write_bytes(bytes.fromhex(json.load(sys.stdin)['payload']))\n`)
  const bytes = randomBytes(24)
  await withSandbox({ root: workspace, worker, inputs: [], inputBytes: 1024, outputBytes: 1024, stdoutBytes: 1024,
    image: 'gis-oci-cpu', memoryBytes, stagingBytes: MiB, governance: { cpuThreads: 1 },
    destination: { path: outputName, directory: false, files: [outputName] } }, AbortSignal.timeout(45_000), async job => {
    const name = basename(dirname(job.output)).slice(1)
    assert.match(name, workspaceContainer)
    appendFileSync(journal, name + '\n')
    await job.run({ payload: bytes.toString('hex') })
    await job.readback()
  })
  assert.deepEqual(await readFile(join(workspace, outputName)), bytes)
}

/** Keep native acceptance independent of OCI availability and report the lane that failed. */
export async function verifyWindowsLanes(mode, { native, probe, oci }) {
  const report = { outcome: 'failed', mode, native: { status: 'NOT_RUN', checks: {} }, oci: { status: 'NOT_RUN', checks: {} } }
  let lane = report.native
  let stage = 'environment'
  const setStage = value => { stage = value }
  try {
    await native(lane.checks, setStage)
    lane.status = 'PASS'
    lane = report.oci
    stage = 'oci-prerequisites'
    const prerequisites = mode === 'native' ? { status: 'LIMITED', reason: 'NATIVE_MODE' } : await probe()
    if (prerequisites.status === 'LIMITED') {
      Object.assign(lane, prerequisites)
      report.outcome = 'limited'
    } else {
      await oci(prerequisites.binding, lane.checks, setStage)
      lane.status = 'PASS'
      report.outcome = 'passed'
    }
  } catch (error) {
    lane.status = 'FAIL'
    Object.assign(report, { failedStage: stage, error: failureDetails(error) })
  }
  return report
}

/** Translate both acceptance lanes and the selected execution mode into the CLI status. */
export function windowsExitCode({ outcome, mode }) {
  if (outcome === 'pending') return 2
  if (outcome === 'limited' && mode === 'require-oci') return 3
  return outcome === 'passed' || outcome === 'limited' ? 0 : 1
}

async function verifyWindows(mode) {
  const budget = serialBudget()
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'gis-windows-oci-'))
  const root = join(scratch, 'acceptance')
  const launcherRoot = join(root, 'launcher')
  const journal = join(root, 'containers')
  let env
  let binding
  let credentialFixture
  const report = await verifyWindowsLanes(mode, {
    async native(checks, stage) {
      stage('python')
      const { trustedPython, privateDir } = await import(new URL('common.js', launcherTypes))
      const python = pythonEnvironment(process.env, trustedPython)
      privateDir(root, true)
      env = await isolatedEnvironment(root, python)
      const version = parsePythonVersion(run(env.GIS_HOST_PYTHON, ['-I', '-B', '-S', '-c',
        'import platform, sqlite3, sys; assert sys.platform == "win32"; print("Python " + platform.python_version())'], env))
      assert(version, 'Install and pin Windows Python 3.13 or later with SQLite')
      checks.python = version
      stage('credentials')
      const { windowsCredential } = await import(new URL('credentials.js', launcherTypes))
      credentialFixture = use => withCredentialFixture((...args) => credentialCommand(env, ...args), windowsCredential, use)
      await credentialFixture(async () => {})
      checks.credentialManager = true
      stage('storage')
      const { openResourceDatabase } = await import('../../packages/gis/sandbox-runner/hardware/index.mjs')
      privateDir(dirname(env.GIS_RESOURCE_BROKER_DB), true)
      verifyWalLifecycle(join(dirname(env.GIS_RESOURCE_BROKER_DB), 'acceptance.sqlite'), env.GIS_HOST_PYTHON, openResourceDatabase)
      const usage = JSON.parse(run(process.execPath, [cliPath, launcherRoot, 'usage'], env))
      assert.equal(usage.failed, false)
      assert.equal(usage.requests, 0)
      assert.equal(usage.pending, 0)
      checks.storage = { journalMode: 'wal', activePrivateNtfs: ['database', '-wal', '-shm'], reopened: true }
    },
    probe: () => probeOciPrerequisites(env),
    async oci(engine, checks, stage) {
      stage('gis-doctor')
      await writeFile(journal, '', { flag: 'wx' })
      binding = engine
      await credentialFixture(async target => {
        const diagnosis = JSON.parse(run(process.execPath, ['--import', import.meta.url, ...doctorArgv(cliPath, launcherRoot)],
          { ...env, GIS_ACCEPTANCE_DOCTOR_JOURNAL: journal, GIS_ACCEPTANCE_MEMORY_MB: String(budget.memoryBudgetMb),
            GIS_ACCEPTANCE_DOCKER_BINDING: JSON.stringify(binding), GIS_ACCEPTANCE_CREDENTIAL_TARGET: target }, 90_000))
        checks.doctorFailures = diagnosis.checks.filter(check => !check.ok).map(check => check.name)
        assert.equal(diagnosis.os, 'win32')
        assert.equal(diagnosis.mode, 'oci')
        assert.equal(diagnosis.ready, true)
        assert.equal(diagnosis.hardwareProfile?.sandbox?.oci, true)
        const names = (await readFile(journal, 'utf8')).trim().split(/\r?\n/u)
        assert.equal(names.filter(name => pythonContainer.test(name)).length, 1, 'Expected one Python GDAL/PROJ probe')
        assert.equal(names.filter(name => hardwareContainer.test(name)).length, 1, 'Expected one Node hardware CPU probe')
        assert.equal(await readFile(journal + '.hardware-ok', 'utf8'), '1', 'Expected the Node hardware CPU probe receipt')
        checks.doctor = { pythonGdalProj: true, nodeHardwareCpu: true }
      })
      stage('workspace')
      const { createPrivateFile } = await import(new URL('common.js', launcherTypes))
      createPrivateFile(join(root, '.oci-engine.json'), JSON.stringify({ name: docker, path: binding[0],
        endpoint: binding[1].slice('--host='.length), identity: null }))
      run(process.execPath, [scriptPath, '--workspace-worker', root, journal, String(budget.memoryBudgetMb)],
        { ...env, GIS_WORKSPACE_ROOT: join(root, 'workspace'), GIS_DOCTOR_SNAPSHOT: join(root, 'doctor.json') }, 90_000)
      checks.workspaceWrite = true
      checks.readOnlyReadback = true
    },
  })

  let cleanup
  try {
    if (binding) {
      const names = (await readFile(journal, 'utf8')).trim().split(/\r?\n/u).filter(Boolean)
      assert(names.every(name => pythonContainer.test(name) || hardwareContainer.test(name) || workspaceContainer.test(name)))
      cleanup = { inspectedNames: names }
      const [cli, host] = binding
      const list = () => leftoverContainers(run(cli, [host, 'ps', '--all', '--format', '{{.Names}}'], env), names)
      const leftover = list()
      Object.assign(cleanup, { leftover, remaining: leftover })
      for (const name of leftover) run(cli, [host, 'rm', '-f', '-v', name], env)
      if (leftover.length) cleanup.remaining = list()
    }
  } catch (error) {
    cleanup = { ...cleanup, unverified: true, error: failureDetails(error) }
  }
  try {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    cleanup = { ...cleanup, scratchRemovalFailed: true, scratchError: failureDetails(error) }
  }
  if (cleanup?.unverified || cleanup?.leftover?.length) {
    report.oci.status = 'FAIL'
    report.outcome = 'failed'
    report.failedStage ??= 'oci-cleanup'
  }
  if (cleanup?.scratchRemovalFailed) {
    report.outcome = 'failed'
    report.failedStage ??= 'scratch-cleanup'
  }
  return { ...report, platform: process.platform, release: release(), memoryBudgetMb: budget.memoryBudgetMb,
    concurrency: budget.concurrency, ...(cleanup && { cleanup }) }
}

if (!import.meta.main && process.platform === 'win32' && process.env.GIS_ACCEPTANCE_DOCTOR_JOURNAL) {
  assert.equal(process.argv[3], 'gis-doctor')
  installDoctorGuard(process.env.GIS_ACCEPTANCE_DOCTOR_JOURNAL, Number(process.env.GIS_ACCEPTANCE_MEMORY_MB),
    JSON.parse(process.env.GIS_ACCEPTANCE_DOCKER_BINDING), process.env.GIS_ACCEPTANCE_CREDENTIAL_TARGET)
}

if (import.meta.main) {
  const pending = windowsPending(process.platform)
  const [action, root, journal, memoryBudgetMb] = process.argv.slice(2)
  const worker = action === '--workspace-worker'
  try {
    if (!worker) {
      assert(process.argv.length <= 3 && [undefined, '--native', '--auto', '--require-oci'].includes(action),
        'Expected --native, --auto or --require-oci')
    }
    if (pending && !(worker && root === '--check')) {
      console.log(JSON.stringify(pending))
      process.exitCode = windowsExitCode(pending)
    } else if (worker) {
      await workspaceTransaction(root, journal, Number(memoryBudgetMb))
    } else {
      const report = await verifyWindows(action?.slice(2) ?? 'auto')
      console.log(JSON.stringify(report))
      process.exitCode = windowsExitCode(report)
    }
  } catch (error) {
    console.log(JSON.stringify({ outcome: 'failed', platform: process.platform,
      failedStage: worker ? 'workspace' : 'execution', error: failureDetails(error) }))
    process.exitCode = 1
  }
}
