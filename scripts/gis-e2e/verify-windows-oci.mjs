/**
 * Verify Windows OCI from a checkout with built launcher and sandbox-runner artifacts.
 * Run `node scripts/gis-e2e/verify-windows-oci.mjs` with Windows Python 3.13+ on PATH,
 * Docker Desktop using the local Linux engine and gis-oci-cpu:v7 already installed.
 * The single 1 GiB CPU worker leaves headroom for Docker on a 2560 MiB WSL VM.
 * Exit 2 means pending on a non-Windows host. Exit 1 means a Windows check failed.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { release, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const cliPath = join(repo, 'packages/gis/launcher-core/lib/cli.js')
const runnerUrl = pathToFileURL(join(repo, 'packages/gis/sandbox-runner/lib/index.js'))
const scriptPath = fileURLToPath(import.meta.url)
const MiB = 2 ** 20
const docker = 'docker'
const outputName = 'workspace-receipt.bin'
const doctorContainer = /^gis-hardware-[a-f0-9-]{36}$/u
const workspaceContainer = /^gis-task-[a-f0-9]{32}$/u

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
  assert.equal(args[0], 'create')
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

function installDoctorGuard(journal, memoryBudgetMb) {
  // This module is preloaded only in the doctor subprocess. Its argv and real probe replies stay intact.
  const child = createRequire(import.meta.url)('node:child_process')
  const spawn = child.spawnSync
  child.spawnSync = (command, args, options) => {
    const executable = basename(command).toLowerCase().replace(/\.exe$/u, '')
    if (['cmdkey', 'podman', 'nvidia-smi'].includes(executable)) return { status: 1, stdout: '' }
    if (executable !== docker) return spawn(command, args, options)
    if (args[0] === 'create') {
      const name = args[args.indexOf('--name') + 1]
      assert.match(name, doctorContainer)
      args = capDoctorCreate(args, memoryBudgetMb)
      appendFileSync(journal, name + '\n')
    } else assert(['--version', 'context', 'info', 'start', 'rm', 'ps'].includes(args[0]), 'Unexpected doctor Docker command')
    return spawn(command, args, options)
  }
  syncBuiltinESMExports()
}

function run(command, args, env, timeout = 15_000) {
  return execFileSync(command, args, { env, cwd: env.TEMP, timeout, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MiB }).trim()
}

async function isolatedEnvironment(root) {
  const env = {}
  for (const name of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ProgramFiles']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    env[name] = join(root, name.toLowerCase())
    await mkdir(env[name], { mode: 0o700 })
  }
  return { ...env, GIS_SANDBOX_MODE: 'L1_OCI', GIS_OCI_ENGINE: docker,
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite') }
}

const credentialCheck = String.raw`
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'gis-launcher-core'
$null = New-Item -ItemType Directory -Path $dir
$file = Join-Path $dir 'deepseek.xml'
$sample = [guid]::NewGuid().ToString('N')
$fixture = [PSCredential]::new('gis-oci-acceptance', (ConvertTo-SecureString $sample -AsPlainText -Force))
$fixture | Export-Clixml -LiteralPath $file
$restored = Import-Clixml -LiteralPath $file
if ($restored -isnot [PSCredential] -or $restored.GetNetworkCredential().Password -cne $sample) { exit 1 }
`

function failureDetails(error) {
  const details = { message: String(error?.message ?? error).slice(0, 4096) }
  if (error?.code !== undefined) details.code = error.code
  if (error?.cause !== undefined) details.cause = String(error.cause).slice(0, 4096)
  if (error?.stdout) details.stdout = String(error.stdout).trim().slice(0, 4096)
  if (error?.stderr) details.stderr = String(error.stderr).trim().slice(0, 4096)
  return details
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

async function verifyWindows() {
  const budget = serialBudget()
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gis-windows-oci-'))
  const journal = join(root, 'containers')
  const checks = {}
  let stage = 'environment'
  let env
  let engineVerified = false
  let failure
  try {
    env = await isolatedEnvironment(root)
    await writeFile(journal, '', { flag: 'wx' })
    stage = 'python'
    const version = parsePythonVersion(run('python.exe', ['-I', '-B', '-c',
      'import platform, sqlite3, sys; assert sys.platform == "win32"; print("Python " + platform.python_version())'], env))
    assert(version, 'Install Windows Python 3.13 or later on PATH')
    checks.python = version
    stage = 'credentials'
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', credentialCheck], env)
    checks.syntheticDpapi = true
    stage = 'engine'
    const endpoint = run(docker, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], env)
    assert.match(endpoint, /^npipe:\/{4}\.\/pipe\/[\w.-]+$/iu)
    assert.equal(run(docker, ['info', '--format', '{{.OSType}}'], env), 'linux')
    engineVerified = true
    stage = 'gis-doctor'
    const launcherRoot = join(root, 'launcher')
    await mkdir(launcherRoot)
    await writeFile(join(launcherRoot, 'policy.json'), JSON.stringify({ concurrency: budget.concurrency }))
    const diagnosis = JSON.parse(run(process.execPath, ['--import', import.meta.url, ...doctorArgv(cliPath, launcherRoot)],
      { ...env, GIS_ACCEPTANCE_DOCTOR_JOURNAL: journal, GIS_ACCEPTANCE_MEMORY_MB: String(budget.memoryBudgetMb) }, 90_000))
    const failedChecks = diagnosis.checks.filter(check => !check.ok).map(check => check.name)
    if (failedChecks.length) checks.doctorFailures = failedChecks
    assert.equal(diagnosis.os, 'win32')
    assert.equal(diagnosis.mode, 'oci')
    assert.equal(diagnosis.ready, true)
    assert.equal(diagnosis.hardwareProfile?.sandbox?.oci, true)
    assert(doctorContainer.test((await readFile(journal, 'utf8')).trim()))
    checks.doctor = true
    stage = 'storage'
    const usage = JSON.parse(run(process.execPath, [cliPath, launcherRoot, 'usage'], env))
    assert.equal(usage.failed, false)
    assert.equal(usage.requests, 0)
    assert.equal(usage.pending, 0)
    checks.storage = true
    stage = 'workspace'
    run(process.execPath, [scriptPath, '--workspace-worker', root, journal, String(budget.memoryBudgetMb)], env, 90_000)
    checks.workspaceWrite = true
    checks.readOnlyReadback = true
  } catch (error) {
    failure = { failedStage: stage, error: failureDetails(error) }
  }

  let cleanup
  try {
    if (engineVerified) {
      const names = (await readFile(journal, 'utf8')).trim().split(/\r?\n/u).filter(Boolean)
      assert(names.every(name => doctorContainer.test(name) || workspaceContainer.test(name)))
      cleanup = { inspectedNames: names }
      const list = () => leftoverContainers(run(docker, ['ps', '--all', '--format', '{{.Names}}'], env), names)
      const leftover = list()
      Object.assign(cleanup, { leftover, remaining: leftover })
      for (const name of leftover) run(docker, ['rm', '-f', '-v', name], env)
      if (leftover.length) cleanup.remaining = list()
    }
  } catch (error) {
    cleanup = { ...cleanup, unverified: true, error: failureDetails(error) }
  }
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    cleanup = { ...cleanup, scratchRemovalFailed: true, scratchError: failureDetails(error) }
  }
  const outcome = failure || cleanup?.unverified || cleanup?.leftover?.length || cleanup?.scratchRemovalFailed ? 'failed' : 'passed'
  return { outcome, platform: process.platform, release: release(), memoryBudgetMb: budget.memoryBudgetMb,
    concurrency: budget.concurrency, checks, ...failure, ...(cleanup && { cleanup }) }
}

if (!import.meta.main && process.platform === 'win32' && process.env.GIS_ACCEPTANCE_DOCTOR_JOURNAL) {
  assert.equal(process.argv[3], 'gis-doctor')
  installDoctorGuard(process.env.GIS_ACCEPTANCE_DOCTOR_JOURNAL, Number(process.env.GIS_ACCEPTANCE_MEMORY_MB))
}

if (import.meta.main) {
  const pending = windowsPending(process.platform)
  const [action, root, journal, memoryBudgetMb] = process.argv.slice(2)
  const worker = action === '--workspace-worker'
  if (pending && !(worker && root === '--check')) {
    console.log(JSON.stringify(pending))
    process.exitCode = 2
  } else {
    try {
      if (worker) await workspaceTransaction(root, journal, Number(memoryBudgetMb))
      else {
        assert.equal(action, undefined, 'Expected no arguments')
        const report = await verifyWindows()
        console.log(JSON.stringify(report))
        if (report.outcome !== 'passed') process.exitCode = 1
      }
    } catch (error) {
      console.log(JSON.stringify({ outcome: 'failed', platform: process.platform,
        failedStage: worker ? 'workspace' : 'execution', error: failureDetails(error) }))
      process.exitCode = 1
    }
  }
}
