/** Offline tests for native host paths and the Windows OCI acceptance entry point. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hostPythonCommand, smokeFileUrl, smokeHostPaths } from './smoke-host.mjs'
import {
  capDoctorCreate, doctorArgv, leftoverContainers, parsePythonVersion, serialBudget, windowsPending,
} from './verify-windows-oci.mjs'

test('smoke host selects host commands and deployment paths for Linux and Windows', () => {
  assert.equal(hostPythonCommand('linux', {}), '/usr/bin/python3')
  assert.equal(hostPythonCommand('linux', { GIS_HOST_PYTHON: '/opt/GIS tools/python' }), '/opt/GIS tools/python')
  assert.equal(hostPythonCommand('win32', {}), 'python.exe')
  const python = String.raw`C:\Program Files\Python313\python.exe`
  assert.equal(hostPythonCommand('win32', { GIS_HOST_PYTHON: python }), python)
  assert.deepEqual(smokeHostPaths('/fixtures/smoke', 'linux', {}), {
    regression: '/opt/venvs/stat-regression', gama: '/usr/bin/gama-local',
  })
  assert.deepEqual(smokeHostPaths(String.raw`D:\GIS lane`, 'win32', {}), {
    regression: String.raw`D:\GIS lane\image-runtime\stat-regression`, gama: String.raw`D:\GIS lane\image-runtime\gama-local`,
  })
  assert.deepEqual(smokeHostPaths(String.raw`D:\GIS lane`, 'win32', {
    GIS_REGRESSION_RUNTIME: 'C:/GIS tools/regression', GIS_GAMA_BINARY: 'C:/GIS tools/gama',
  }), { regression: String.raw`C:\GIS tools\regression`, gama: String.raw`C:\GIS tools\gama` })
})

test('smoke host builds ESM URLs for files and directory bases on either platform', () => {
  for (const { platform, lane, url } of [
    { platform: 'linux', lane: '/fixtures/GIS lane #1', url: 'file:///fixtures/GIS%20lane%20%231/' },
    { platform: 'win32', lane: String.raw`D:\GIS lane #1`, url: 'file:///D:/GIS%20lane%20%231/' },
  ]) {
    const base = smokeFileUrl(lane, { platform, directory: true })
    assert.equal(base.href, url)
    assert.equal(new URL('cordis.yml', base).href, url + 'cordis.yml')
    const separator = platform === 'win32' ? '\\' : '/'
    assert.equal(smokeFileUrl(lane + separator + 'index.ts', { platform }).href, url + 'index.ts')
  }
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
  const args = ['create', '--pull=never', '--network=none', '--memory=2147483648', '--memory-swap=2147483648']
  const capped = ['create', '--pull=never', '--network=none', '--memory=1073741824', '--memory-swap=1073741824']
  assert.deepEqual(capDoctorCreate(args, 1024), capped)
  assert.deepEqual(capDoctorCreate(capped, 1024), capped)
  assert.equal(args[3], '--memory=2147483648')
  for (const invalid of [args.slice(0, -1), [...args, '--memory=1'], [...args, '--gpus=all'],
    args.map(arg => arg === '--pull=never' ? '--pull=always' : arg)]) {
    assert.throws(() => capDoctorCreate(invalid, 1024))
  }
})

test('cleanup detects exact owned names in Docker output with either line ending', () => {
  const task = 'gis-task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const doctor = 'gis-hardware-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  assert.deepEqual(leftoverContainers(`unrelated\r\n${task}\r\n${doctor}\r\n`, [task, doctor]), [task, doctor])
  assert.deepEqual(leftoverContainers(`unrelated\n${task}-other\n`, [task, doctor]), [])
  assert.deepEqual(leftoverContainers('', [task, doctor]), [])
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

test('plain Node boots the built workspace worker outside the checkout and reports missing artifacts', async t => {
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
  assert.deepEqual(boot(script), { status: 0, report: {
    entry: new URL('../../packages/gis/sandbox-runner/lib/index.js', import.meta.url).href, ready: true,
  } })
  const scripts = join(cwd, 'scripts', 'gis-e2e')
  await mkdir(scripts, { recursive: true })
  const isolated = join(scripts, 'verify-windows-oci.mjs')
  await copyFile(script, isolated)
  const { status, report } = boot(isolated)
  assert.equal(status, 1)
  assert.equal(report.failedStage, 'workspace')
  assert.equal(report.error.code, 'ERR_MODULE_NOT_FOUND')
  assert.match(report.error.message, /sandbox-runner/u)
})
