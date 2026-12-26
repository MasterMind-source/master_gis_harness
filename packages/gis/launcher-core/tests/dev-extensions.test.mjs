/** Local authoring custody and production dependency isolation. */
import assert from 'node:assert/strict'
import child from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import fs, { chmodSync, globSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import paths, { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import threads from 'node:worker_threads'
import { ResourceBroker } from '../../sandbox-runner/src/resource-broker.ts'
import { privateDir, privatePrincipal } from '../src/common.ts'
import { replaceJson } from '../src/instances.ts'
import { Ledger } from '../src/ledger.ts'
import { trustedPython } from '../src/release.ts'
import { initializeDevExtensionStorage } from '../src/dev-extensions.ts'

const dev = 'gis-pack-geoai-dev'
const posix = { skip: process.platform === 'win32' }
const unsafe = { code: 'UNSAFE_DEV_EXTENSION_STORAGE' }

function instance(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-dev-storage-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('an ordinary instance, an unauthorized developer pack and flagship never provision a key', t => {
  const root = instance(t)
  for (const [packs, authorized] of [[['gis-pack-vector-data'], true], [[dev], false], [[dev, 'gis-pack-workbench-all'], true]]) {
    assert.equal(initializeDevExtensionStorage(root, packs, authorized), undefined)
  }
  assert.deepEqual(readdirSync(root), [])
})

test('local key custody has exact permissions, a separate public PEM and stable trust on reopening', posix, t => {
  const root = instance(t)
  const storage = initializeDevExtensionStorage(root, [dev], true)
  const { keyDirectory, extensions, revocationPath, revocationCheckpointPath } = storage
  const keyPath = join(keyDirectory, 'ed25519-private.pem')
  assert.deepEqual(readdirSync(keyDirectory), ['ed25519-private.pem'])
  assert.equal(statSync(keyDirectory).mode & 0o7777, 0o700)
  assert.equal(statSync(keyPath).mode & 0o7777, 0o600)
  assert.equal(statSync(extensions.storeRoot).mode & 0o7777, 0o700)
  assert.equal(dirname(keyDirectory), dirname(extensions.publicKeyPath))
  assert.equal(extensions.trustDomain, 'local-authoring')
  assert.equal(extensions.revocationPublicKeyPath, extensions.publicKeyPath)
  assert.equal(revocationPath, extensions.storeRoot + '.revocations.jsonl')
  assert.equal(revocationCheckpointPath, revocationPath + '.checkpoint')
  assert.equal(createPublicKey(readFileSync(keyPath)).export({ format: 'pem', type: 'spki' }),
    readFileSync(extensions.publicKeyPath, 'utf8'))
  assert.deepEqual(initializeDevExtensionStorage(root, [dev], true), storage)
  assert.notEqual(initializeDevExtensionStorage(instance(t), [dev], true).keyFingerprint, storage.keyFingerprint)
})

test('the launcher refuses private storage owned by a different UID', posix, t => {
  const root = instance(t)
  const foreignUid = statSync(root).uid + 1
  t.mock.method(process, 'getuid', () => foreignUid)
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), unsafe)
  assert.deepEqual(readdirSync(root), [])
})

test('missing or unpinned Windows Python cannot provision storage or open SQLite', t => {
  const root = instance(t)
  t.mock.property(process, 'platform', 'win32')
  const env = { ...process.env, PATH: root }
  delete env.GIS_LAUNCHER_PYTHON
  delete env.GIS_LAUNCHER_PYTHON_SHA256
  t.mock.property(process, 'env', env)
  const denied = { code: 'CHECK_LAUNCHER_PYTHON' }
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), denied)
  assert.throws(() => new Ledger(root), denied)
  assert.throws(() => Ledger.history(root, null), denied)
  assert.throws(() => replaceJson(join(root, 'config.json'), {}), denied)
  for (const file of ['python.exe', 'C:python.exe', '\\\\server\\python.exe', 'C:\\dir\\..\\python.exe']) {
    assert.throws(() => trustedPython(file, '0'.repeat(64)), denied)
  }
  assert.deepEqual(readdirSync(root), [])
})

test('Unix private ownership requires an available UID', posix, t => {
  const root = instance(t)
  assert.deepEqual(privatePrincipal(root, 'directory', 'UNSAFE_DIRECTORY'), { uid: statSync(root).uid })
  t.mock.property(process, 'getuid', undefined)
  assert.throws(() => privateDir(root), { code: 'UNSAFE_DIRECTORY' })
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), unsafe)
})

const violations = [
  ['key directory permissions', storage => chmodSync(storage.keyDirectory, 0o750)],
  ['key file permissions', (_storage, path) => chmodSync(path, 0o640)],
  ['extra key file', storage => writeFileSync(join(storage.keyDirectory, 'extra'), '')],
  ['hard-linked private key', (storage, path) => linkSync(path, join(storage.root, 'extra'))],
  ['private key symlink', (_storage, path, root) => redirect(path, root)],
  ['public key symlink', (storage, _path, root) => redirect(storage.extensions.publicKeyPath, root)],
  ['key directory symlink', (storage, _path, root) => redirect(storage.keyDirectory, root)],
  ['store directory symlink', (storage, _path, root) => redirect(storage.extensions.storeRoot, root)],
  ['dev root symlink', (storage, _path, root) => redirect(storage.root, root)],
  ['revocation log symlink', (storage, path) => {
    symlinkSync(path, storage.revocationPath)
    writeFileSync(storage.revocationCheckpointPath, '', { mode: 0o600 })
  }],
  ['partial revocation state', storage => writeFileSync(storage.revocationPath, '', { mode: 0o600 })],
  ['revocation checkpoint permissions', storage => {
    writeFileSync(storage.revocationPath, '', { mode: 0o600 })
    writeFileSync(storage.revocationCheckpointPath, '')
    chmodSync(storage.revocationCheckpointPath, 0o644)
  }],
  ['different public key', storage => writeFileSync(storage.extensions.publicKeyPath,
    generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }))],
]

function redirect(path, root) {
  const moved = join(root, 'outside')
  renameSync(path, moved)
  symlinkSync(moved, path)
}

test('unsafe signing and revocation paths stop launch', posix, async t => {
  for (const [name, violate] of violations) {
    await t.test(name, t => {
      const root = instance(t)
      const storage = initializeDevExtensionStorage(root, [dev], true)
      violate(storage, join(storage.keyDirectory, 'ed25519-private.pem'), root)
      assert.throws(() => initializeDevExtensionStorage(root, [dev], true), unsafe)
    })
  }
  const parent = instance(t)
  const alias = join(parent, 'alias')
  symlinkSync(instance(t), alias)
  assert.throws(() => initializeDevExtensionStorage(alias, [dev], true), unsafe)
})

test('a public test-pack signing key cannot be enrolled as a local extension key', posix, t => {
  const root = instance(t)
  const storage = initializeDevExtensionStorage(root, [dev], true)
  const seed = createHash('sha256').update('gis-release-manifest.v2 public dev-test fixture').digest()
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' })
  writeFileSync(join(storage.keyDirectory, 'ed25519-private.pem'), key.export({ format: 'pem', type: 'pkcs8' }))
  writeFileSync(storage.extensions.publicKeyPath, createPublicKey(key).export({ format: 'pem', type: 'spki' }))
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), unsafe)
})

test('launcher and workbench policy have no source or manifest reference to the developer package', () => {
  for (const url of [new URL('../', import.meta.url), new URL('../../../preset/gis-workbench-policy/', import.meta.url)]) {
    for (const file of globSync(['package.json', 'src/**/*.ts'], { cwd: fileURLToPath(url) })) {
      assert.doesNotMatch(readFileSync(new URL(file, url), 'utf8'), /agent-plugin-creation/u, file)
    }
  }
})

const python = 'C:\\Trusted\\python.exe'
const sid = 'S-1-5-21-123'
const refused = { code: 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED' }
const rate = { input: 1, output: 2, context: 10 }

test('a real pin worker acknowledges SQLite readiness, recheck and release on one shared integer', async t => {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const request = { path: 'C:\\Private\\usage.sqlite', sid, kind: 'sqlite' }
  // Substitute the Windows helper process only. Run the shipped worker entry and IPC on Node.
  const helper = `
    const frames = [JSON.stringify(${JSON.stringify(request)}) + '\\n', '?', 'W', '?']
    let pending = ''
    for await (const chunk of process.stdin) {
      pending += chunk
      if (!frames[0]?.startsWith(pending)) process.exit(1)
      if (pending === frames[0]) {
        frames.shift()
        pending = ''
        process.stdout.write('1')
      }
    }
    if (frames.length) process.exitCode = 1
  `
  const bootstrap = `
    import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const spawn = child.spawn
    child.spawn = (_file, _args, options) => spawn(process.execPath,
      ['--input-type=module', '-e', ${JSON.stringify(helper)}], options)
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', { value: 'win32' })
    await import(${JSON.stringify(import.meta.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware'))})
  `
  const worker = new threads.Worker(new URL('data:text/javascript,' + encodeURIComponent(bootstrap)), {
    workerData: { launcherPrivatePin: { state, request, python } }, execArgv: [],
  })
  const exit = new Promise((resolve, reject) => worker.once('exit', resolve).once('error', reject))
  t.after(async () => {
    if (worker.threadId !== -1) {
      worker.postMessage('release')
      await exit
    }
  })
  function expect(previous, next) {
    assert.notEqual(Atomics.wait(state, 0, previous, 5000), 'timed-out')
    assert.equal(Atomics.load(state, 0), next)
  }
  expect(0, 1)
  for (const command of ['check', 'wal', 'check']) {
    assert.equal(Atomics.compareExchange(state, 0, 1, 0), 1)
    worker.postMessage(command)
    expect(0, 1)
  }
  worker.postMessage('release')
  expect(1, 2)
  assert.equal(await exit, 0)
})

// Keep the real helper protocol and SQLite engine. Substitute only the Windows host and pin worker.
function windowsHost(t) {
  const binary = Buffer.from('test interpreter')
  const digest = createHash('sha256').update(binary).digest('hex')
  const host = { calls: [], events: [], deny: false, sid, pin: true }
  t.mock.property(process, 'platform', 'win32')
  t.mock.property(process, 'env', { ...process.env, GIS_HOST_PYTHON: python,
    GIS_LAUNCHER_PYTHON: python, GIS_LAUNCHER_PYTHON_SHA256: digest })
  if (process.getuid) t.mock.property(process, 'getuid', undefined)
  function intercept(module, method, substitute) {
    const original = module[method]
    t.mock.method(module, method, (path, ...args) => path === python ? substitute : original(path, ...args))
  }
  intercept(paths, 'isAbsolute', true)
  intercept(fs, 'realpathSync', python)
  intercept(fs, 'accessSync', undefined)
  intercept(fs, 'lstatSync', { isFile: () => true })
  intercept(fs, 'readFileSync', binary)
  t.mock.method(child, 'spawnSync', (file, args, options) => {
    assert.equal(file, python)
    assert.deepEqual(args.slice(0, 3), ['-I', '-B', '-S'])
    assert.equal(options.shell, false)
    const end = options.input.indexOf(10)
    const request = JSON.parse(options.input.subarray(0, end))
    const { op, path, create } = request
    host.calls.push(request)
    host.events.push(op)
    if (host.deny) return { status: 1 }
    let present = true
    let data = Buffer.alloc(0)
    if (op === 'mkdir') fs.mkdirSync(path)
    if (op === 'ensure' && !fs.existsSync(path)) fs.mkdirSync(path)
    if (op === 'write') writeFileSync(path, options.input.subarray(end + 1), { flag: request.replace ? 'w' : 'wx' })
    if (op === 'read') data = readFileSync(path)
    if (op === 'sqlite') {
      if (create && !fs.existsSync(path)) writeFileSync(path, '', { mode: 0o600, flag: 'wx' })
      present = fs.existsSync(path)
    }
    const reply = Buffer.from(JSON.stringify({ sid: op === 'sqlite' ? host.sid : sid, size: data.length, present }) + '\n')
    return { status: 0, stderr: Buffer.alloc(0), stdout: Buffer.concat([reply, data]) }
  })
  t.mock.property(threads, 'Worker', class {
    constructor(_url, { workerData: { launcherPrivatePin: { state, request } } }) {
      assert.equal(request.sid, sid)
      assert.equal(request.kind, 'sqlite')
      this.state = state
      host.events.push('pin')
      Atomics.store(state, 0, host.pin ? 1 : -1)
    }
    once() {}
    terminate() { host.events.push('terminate') }
    postMessage(command) {
      if (command === 'check' || command === 'wal') {
        if (command === 'wal') host.events.push('journal')
        Atomics.store(this.state, 0, 1)
        return
      }
      host.events.push('release')
      Atomics.store(this.state, 0, 2)
    }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return host
}

test('Windows SID, exclusive key provisioning, bounded key reads and atomic JSON use the pinned helper', t => {
  const root = instance(t)
  const host = windowsHost(t)
  assert.equal(trustedPython(), python)
  const pin = process.env.GIS_LAUNCHER_PYTHON_SHA256
  process.env.GIS_LAUNCHER_PYTHON_SHA256 = '0'.repeat(64)
  assert.throws(() => trustedPython(python, pin), { code: 'CHECK_LAUNCHER_PYTHON' })
  process.env.GIS_LAUNCHER_PYTHON_SHA256 = pin
  assert.deepEqual(privatePrincipal(root, 'directory', 'UNSAFE_DIRECTORY'), { sid })
  const storage = initializeDevExtensionStorage(root, [dev], true)
  assert.deepEqual(initializeDevExtensionStorage(root, [dev], true), storage)
  replaceJson(join(root, 'config.json'), { test: true })
  assert.equal(host.calls.filter(call => call.op === 'mkdir').length, 3)
  assert.deepEqual(host.calls.filter(call => call.op === 'write').map(call => !!call.replace), [false, false, true])
  assert.deepEqual(host.calls.filter(call => call.op === 'read').map(call => call.maxBytes), [4096, 4096, 4096, 4096])
  host.deny = true
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), refused)
  const count = host.calls.length
  delete process.env.GIS_LAUNCHER_PYTHON_SHA256
  assert.throws(() => privateDir(root), { code: 'CHECK_LAUNCHER_PYTHON' })
  process.env.GIS_LAUNCHER_PYTHON_SHA256 = '0'.repeat(64)
  assert.throws(() => privateDir(root), { code: 'CHECK_LAUNCHER_PYTHON' })
  assert.equal(host.calls.length, count)
})

test('Windows writers pin the first rollback journal before switching to WAL and skip it on reopen', t => {
  const root = instance(t)
  const host = windowsHost(t)
  const { prepare } = DatabaseSync.prototype
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql === 'PRAGMA journal_mode=WAL') host.events.push('switch')
    return prepare.call(this, sql)
  })
  for (const open of [() => new Ledger(root), () => new ResourceBroker(join(root, 'broker.sqlite'))]) {
    host.events.length = 0
    open().close()
    open().close()
    assert.deepEqual(host.events.filter(event => event === 'journal' || event === 'switch'),
      ['journal', 'switch', 'switch'])
  }
})

test('Windows ledger holds a live pin and checks the SQLite group around checkpoint and close', t => {
  const root = instance(t)
  const host = windowsHost(t)
  const { prepare, close } = DatabaseSync.prototype
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('wal_checkpoint')) host.events.push('checkpoint')
    return prepare.call(this, sql)
  })
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    host.events.push('close')
    return close.call(this)
  })
  assert.equal(Ledger.history(root, null).requests, 0)
  assert.deepEqual(readdirSync(root), [])
  host.events.length = 0
  const ledger = new Ledger(root, 20)
  ledger.reserve('one', 'map', 'model', rate)
  assert.throws(() => ledger.reserve('two', 'map', 'model', rate), { code: 'BUDGET' })
  assert.equal(ledger.summary().failed, false)
  ledger.close()
  assert.deepEqual(host.events.slice(0, 5), ['ensure', 'verify', 'sqlite', 'pin', 'sqlite'])
  assert.deepEqual(host.events.slice(-7), ['sqlite', 'checkpoint', 'sqlite', 'sqlite', 'close', 'sqlite', 'release'])
  assert.equal(Ledger.history(root, 20).pending, 1)
  assert.equal(host.calls.filter(call => call.op === 'sqlite' && call.create).length, 1)
  assert.ok(host.calls.filter(call => call.op === 'sqlite').every(call => call.path === join(root, 'usage.sqlite')))
})

test('Windows rejects a changed SID, a failed NTFS pin and lost sibling trust without reopening admission', t => {
  const root = instance(t)
  const host = windowsHost(t)
  host.sid = 'S-1-5-21-456'
  assert.throws(() => new Ledger(root), { code: 'UNSAFE_LEDGER' })
  host.sid = sid
  host.pin = false
  assert.throws(() => new Ledger(root), refused)
  host.pin = true
  const ledger = new Ledger(root)
  host.deny = true
  assert.throws(() => ledger.reserve('one', 'map', 'model', rate), refused)
  host.deny = false
  assert.throws(() => ledger.reserve('two', 'map', 'model', rate), { code: 'LEDGER_UNAVAILABLE' })
  host.deny = true
  assert.throws(() => ledger.close(), refused)
  assert.equal(host.events.at(-1), 'release')
  host.deny = false
  assert.equal(Ledger.history(root, null).requests, 0)
})

test('Unix SQLite refuses orphan, linked or permissive siblings and verifies live files through close', posix, t => {
  const root = instance(t)
  const file = join(root, 'usage.sqlite')
  const denied = { code: 'UNSAFE_LEDGER' }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(file + suffix, '', { mode: 0o600 })
    assert.throws(() => Ledger.history(root, null), denied)
    assert.throws(() => new Ledger(root), denied)
    rmSync(file + suffix)
  }
  const ledger = new Ledger(root)
  ledger.reserve('one', 'map', 'model', rate)
  ledger.finish('one', rate, { prompt: 2, completion: 3 })
  for (const name of [file, file + '-wal']) assert.equal(statSync(name).mode & 0o777, 0o600)
  chmodSync(file + '-wal', 0o640)
  assert.throws(() => ledger.reserve('two', 'map', 'model', rate), denied)
  chmodSync(file + '-wal', 0o600)
  ledger.close()
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const path = file + suffix
    linkSync(file, path)
    assert.throws(() => Ledger.whileIdle(root, () => assert.fail()), denied)
    rmSync(path)
    writeFileSync(path, '')
    chmodSync(path, 0o644)
    assert.throws(() => new Ledger(root), denied)
    rmSync(path)
  }
  assert.equal(Ledger.history(root, null).committed, 8)
  const next = new Ledger(root)
  symlinkSync(file, file + '-journal')
  assert.throws(() => next.close(), denied)
})

test('a Windows ledger rejects replacement of a sidecar first seen while active', posix, t => {
  const root = instance(t)
  const host = windowsHost(t)
  const ledger = new Ledger(root)
  const sidecar = join(root, 'usage.sqlite-shm')
  writeFileSync(sidecar, '', { flag: 'wx', mode: 0o600 })
  ledger.summary()
  renameSync(sidecar, sidecar + '.old')
  writeFileSync(sidecar, '', { flag: 'wx', mode: 0o600 })
  assert.throws(() => ledger.reserve('one', 'map', 'model', rate), { code: 'UNSAFE_LEDGER' })
  assert.throws(() => ledger.close(), { code: 'UNSAFE_LEDGER' })
  assert.equal(host.events.at(-1), 'release')
})

test('a Windows ACL refusal before commit rolls back the debit and latches the writer closed', t => {
  const root = instance(t)
  const host = windowsHost(t)
  const ledger = new Ledger(root)
  const { exec } = DatabaseSync.prototype
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql)
    if (sql === 'BEGIN IMMEDIATE') host.deny = true
    return result
  })
  try {
    assert.throws(() => ledger.reserve('one', 'map', 'model', rate), refused)
    host.deny = false
    assert.equal(ledger.summary().failed, true)
    assert.equal(ledger.summary().committed, 0)
    assert.throws(() => ledger.reserve('two', 'map', 'model', rate), { code: 'LEDGER_UNAVAILABLE' })
  } finally { ledger.close() }
})

test('Windows read-only history withholds results if the post-close sibling check fails', t => {
  const root = instance(t)
  const host = windowsHost(t)
  new Ledger(root).close()
  const { close } = DatabaseSync.prototype
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this)
    host.deny = true
  })
  assert.throws(() => Ledger.history(root, null), refused)
  assert.equal(host.events.at(-1), 'release')
})
