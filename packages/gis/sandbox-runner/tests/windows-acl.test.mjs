/** Exercise the private helper protocol without a Windows host or a Python process. */
import assert from 'node:assert/strict'
import child from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ResourceBroker, probeOci } from '../src/index.ts'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertPrivatePermissions, readGpuLeases, resourceBrokerPath, WindowsPrivatePermissionError, windowsPrivateStorage,
} from '../hardware/index.mjs'

const python = 'C:\\Trusted Runtime\\python.exe'
const path = 'D:\\Private\\数据.db'
const sid = 'S-1-5-21-42'
const denied = { code: 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED' }
const read = { op: 'read', path, maxBytes: 4 }

function response(data = Buffer.alloc(0), fields = {}) {
  const line = JSON.stringify({ sid, present: true, size: data.length, ...fields }) + '\n'
  return { status: 0, stderr: Buffer.alloc(0), stdout: Buffer.concat([Buffer.from(line), data]) }
}

function mockWindows(t, run) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const mock = t.mock.method(child, 'spawnSync', run)
  syncBuiltinESMExports()
  Object.defineProperty(process, 'platform', { value: 'win32' })
  t.after(() => {
    Object.defineProperty(process, 'platform', platform)
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  return mock.mock
}

test('metadata stays fail-closed on Windows and POSIX checks retain owner, type and mask semantics', () => {
  const entry = {
    kind: 'file', mode: 0o600, owner: 7, invalid: () => new Error('unsafe'),
    stat: { mode: 0o100600, uid: 7, isFile: () => true, isSymbolicLink: () => false },
  }
  assert.throws(() => assertPrivatePermissions(entry, 'win32'), WindowsPrivatePermissionError)
  assert.throws(() => assertPrivatePermissions(undefined, 'win32'), denied)
  for (const platform of ['linux', 'darwin']) {
    assertPrivatePermissions(undefined, platform)
    assertPrivatePermissions(entry, platform)
    for (const fields of [{ uid: 8 }, { mode: 0o604 }, { isFile: () => false }, { isSymbolicLink: () => true }]) {
      assert.throws(() => assertPrivatePermissions({ ...entry, stat: { ...entry.stat, ...fields } }, platform), /unsafe/u)
    }
  }
})

test('missing or relative trusted Python and excessive byte limits never launch a child', t => {
  const calls = mockWindows(t, () => response())
  for (const file of [undefined, null, '', 'python', 'python.exe', 'C:python.exe', '\\python.exe',
    'C:\\a\\..\\python.exe', '\\\\server\\python.exe', 'D:\\python.cmd', 'D:\\python.exe:foo.exe']) {
    assert.throws(() => windowsPrivateStorage(file, read), denied)
  }
  for (const maxBytes of [-1, 0.5, undefined, 16 * 2 ** 20 + 1]) {
    assert.throws(() => windowsPrivateStorage(python, { ...read, maxBytes }), denied)
  }
  assert.equal(calls.callCount(), 0)
})

test('one isolated child owns each operation including binary transfers and SQLite siblings', t => {
  const bytes = Buffer.from([0, 255, 10, 13])
  const calls = mockWindows(t, (_file, _args, { input }) => {
    const header = JSON.parse(input.subarray(0, input.indexOf(10)))
    return header.op === 'read' ? response(bytes) : response(undefined, { present: header.op !== 'sqlite' || header.create })
  })
  const operations = [
    read, { op: 'write', path, data: bytes, replace: true }, { op: 'write', path, data: bytes },
    { op: 'ensure', path, kind: 'file' }, { op: 'ensure', path, kind: 'directory' },
    { op: 'verify', path, kind: 'file' }, { op: 'verify', path, kind: 'directory' }, { op: 'mkdir', path },
    { op: 'sqlite', path, create: false }, { op: 'sqlite', path, create: true },
  ]
  for (const [i, request] of operations.entries()) {
    const result = windowsPrivateStorage(python, request)
    assert.deepEqual(result, { sid, present: request.create !== false, data: request.op === 'read' ? bytes : Buffer.alloc(0) })
    assert.equal(calls.callCount(), i + 1)
    const [file, argv, options] = calls.calls[i].arguments
    assert.equal(file, python)
    assert.deepEqual(argv, ['-I', '-B', '-S', fileURLToPath(new URL('../host/files.py', import.meta.url)), '--private'])
    assert.equal(options.shell, false)
    assert.deepEqual(Object.keys(options.env), ['SystemRoot'])
    const { data = Buffer.alloc(0), ...fields } = request
    const end = options.input.indexOf(10)
    assert.deepEqual(JSON.parse(options.input.subarray(0, end)), { ...fields, size: data.length })
    assert.deepEqual(options.input.subarray(end + 1), data)
  }
})

test('no retry, fallback or private diagnostics after refusal, incomplete reply or ambiguous outcome', t => {
  const secret = 'sensitive'
  const failures = [
    { ...response(), error: new Error(secret) }, { ...response(), signal: 'SIGTERM' },
    { ...response(), status: 1 }, { ...response(), stderr: Buffer.from(secret) },
    { ...response(), stdout: Buffer.from(secret) }, { ...response(), stdout: Buffer.from('invalid\n') },
    response(undefined, { sid: 'not a SID' }), response(undefined, { present: false }),
    response(undefined, { size: 1 }), response(Buffer.alloc(5)),
  ]
  let outcome
  const calls = mockWindows(t, () => outcome)
  for (outcome of failures) {
    assert.throws(() => windowsPrivateStorage(python, read), error =>
      error instanceof WindowsPrivatePermissionError && !error.message.includes(secret))
  }
  outcome = response(undefined, { present: false })
  assert.throws(() => windowsPrivateStorage(python, { op: 'sqlite', path, create: true }), denied)
  assert.equal(calls.callCount(), failures.length + 1)
})

test('Windows broker reads and writes require trusted Python and verified SQLite siblings', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gis-windows-acl-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'refused-broker.sqlite')
  const calls = mockWindows(t, () => ({ status: 1 }))
  const env = { ...process.env, GIS_RESOURCE_BROKER_DB: db }
  delete env.GIS_HOST_PYTHON
  t.mock.property(process, 'env', env)
  assert.throws(() => resourceBrokerPath(), denied)
  assert.equal(readGpuLeases(), undefined)
  writeFileSync(db, '', { flag: 'wx' })
  assert.throws(() => readGpuLeases(), denied)
  assert.throws(() => new ResourceBroker(db), denied)
  assert.equal(calls.callCount(), 0)
  env.GIS_HOST_PYTHON = python
  assert.throws(() => readGpuLeases(), denied)
  assert.throws(() => new ResourceBroker(db), denied)
  assert.deepEqual(calls.calls.map(({ arguments: [file, , { input }] }) => {
    assert.equal(file, python)
    return JSON.parse(input.toString())
  }), [false, true].map(create => ({ op: 'sqlite', path: db, size: 0, create })))
})

test('Windows OCI probe refuses missing or relative GIS_HOST_PYTHON before spawning', t => {
  const calls = mockWindows(t, () => ({ status: 1 }))
  t.mock.property(process, 'env', {})
  for (const python of [undefined, '', 'python.exe', 'C:python.exe']) {
    process.env.GIS_HOST_PYTHON = python
    assert.throws(() => probeOci(), { code: 'CHECK_GIS_HOST_PYTHON' })
  }
  assert.equal(calls.callCount(), 0)
})
