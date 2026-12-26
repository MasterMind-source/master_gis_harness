import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { extensionFiles, readExtensionActive, revocationFormat } from '@deepseek-ai/dsh-gis-sandbox-runner'
import {
  chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { withRegistryLock } from '../../asset-registry/src/storage.ts'
import {
  ExtensionSnapshotStore, initializeExtensionSigningKey, inspectExtensionPayload, verifyExtensionSnapshot,
} from '../src/lifecycle.ts'
import Creation, { extensionRevocationPath, RevocationStore } from '../src/index.ts'
import { devAuthority } from '../src/dev-extension-storage.ts'
import { readExtensionSigningKey } from '../src/extension-key.ts'
import { canonical } from '../src/integrity.ts'
import { RevocationReader } from '../src/revocation.ts'
import { ensurePrivateDirectory, readMetadata, snapshotIO } from '../src/snapshot-fs.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const snapshotId = snapshot => snapshot.manifest.descriptor.snapshot_id
const windowsPrivate = { code: 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED', message: /native Windows ACL verification is deferred/iu }
const windowsPython = 'C:\\Trusted Runtime\\python.exe'
const windowsSid = 'S-1-5-21-42'

function setHostPython(t, python) {
  const previous = process.env.GIS_HOST_PYTHON
  process.env.GIS_HOST_PYTHON = python
  t.after(() => {
    if (previous === undefined) delete process.env.GIS_HOST_PYTHON
    else process.env.GIS_HOST_PYTHON = previous
  })
}

function mockWindowsStorage(t, respond) {
  t.mock.property(process, 'platform', 'win32')
  t.mock.property(process, 'getuid', undefined)
  t.mock.property(process, 'geteuid', undefined)
  setHostPython(t, windowsPython)
  const child = t.mock.method(childProcess, 'spawnSync', (python, args, options) => {
    assert.equal(python, windowsPython)
    assert.deepEqual(args.slice(0, 3), ['-I', '-B', '-S'])
    assert.equal(options.shell, false)
    assert.deepEqual(Object.keys(options.env), ['SystemRoot'])
    const end = options.input.indexOf(10)
    const request = JSON.parse(options.input.subarray(0, end))
    const data = options.input.subarray(end + 1)
    assert.equal(data.length, request.size)
    const { status = 0, bytes = Buffer.alloc(0), sid = windowsSid } = respond(request, data)
    if (status !== 0 || args.at(-1) !== '--private')
      return { status, stdout: bytes, stderr: Buffer.alloc(0) }
    const header = Buffer.from(JSON.stringify({ sid, present: true, size: bytes.length }) + '\n')
    return { status, stdout: Buffer.concat([header, bytes]), stderr: Buffer.alloc(0) }
  })
  syncBuiltinESMExports()
  t.after(() => {
    child.mock.restore()
    syncBuiltinESMExports()
  })
  return child.mock
}

async function removeFixture(path) {
  const stat = await lstat(path)
  if (stat.isDirectory()) {
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await removeFixture(join(path, name))
  }
  await rm(path, { force: true, recursive: stat.isDirectory() })
}

async function fixture(t) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'extension-snapshots-'))
  t.after(() => removeFixture(parent))
  const keys = join(parent, 'keys')
  const root = join(parent, 'store')
  const source = join(parent, 'source')
  await mkdir(join(source, 'gis'), { recursive: true })
  await writeFile(join(source, 'gis', 'worker.py'), 'def run(): return 1\n')
  const data = Buffer.alloc(150_000, 0xa4)
  await writeFile(join(source, 'geodonnées.bin'), data)
  const [trust, concurrentTrust] = await Promise.all([
    initializeExtensionSigningKey(keys, root), initializeExtensionSigningKey(keys, root),
  ])
  assert.deepEqual(concurrentTrust, trust)
  const store = new ExtensionSnapshotStore(root, trust.pem)
  const probe = await inspectExtensionPayload(source)
  assert.deepEqual(probe.files[0], { path: 'geodonnées.bin', size_bytes: data.length, sha256: sha(data) })
  const input = {
    extension_id: 'layer-qc', version: '1.0.0', kind: 'operator', capability_tags: ['layer:qc'],
    entrypoint: { runtime: 'python', module: 'gis.worker', callable: 'run' },
    schema: { type: 'object', properties: { threshold: { type: 'number', minimum: 0.01 } } },
    contract: { concurrency: 1 }, image_profile: 'cpu', created_at: '2026-01-01T00:00:00Z',
    approval: {
      approved_by: 'reviewer', approved_at: '2026-01-01T00:00:00Z',
      review_digest: sha('review'), payload_sha256: probe.payload_sha256,
    },
  }
  return { root, parent, source, keys, trust, store, input, publish: (changes = {}) =>
    store.publishSnapshot({ ...input, ...changes }, source, keys) }
}

test('the private permission check requires the requested POSIX kind, mode and owner', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'extension-permissions-'))
  t.after(() => removeFixture(root))
  const file = join(root, 'private')
  const alias = join(root, 'alias')
  await writeFile(file, '', { mode: 0o600 })
  await symlink(file, alias)
  const { assertPrivatePermissions } = extensionFiles
  const invalid = () => new Error('permission denied')
  const policy = { kind: 'file', mode: 0o600, owner: 'current', invalid }
  const stat = await lstat(file)
  assert.doesNotThrow(() => assertPrivatePermissions({ ...policy, stat }))
  assert.throws(() => assertPrivatePermissions({ ...policy, stat, owner: stat.uid + 1 }), /permission denied/u)
  await chmod(file, 0o644)
  const readable = await lstat(file)
  const symlinkStat = await lstat(alias)
  for (const unsafe of [readable, symlinkStat]) {
    assert.throws(() => assertPrivatePermissions({ ...policy, stat: unsafe }), /permission denied/u)
  }
  assert.throws(() => assertPrivatePermissions({ ...policy, stat }, 'win32'), windowsPrivate)
})

test('private storage callers refuse Windows before accessing or creating entries', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'extension-permissions-'))
  t.after(() => removeFixture(root))
  const keys = join(root, 'keys')
  const storeRoot = join(root, 'store')
  const publicKeyPath = join(root, 'ed25519-public.pem')
  const revocationPath = extensionRevocationPath(storeRoot)
  const { publicKey } = generateKeyPairSync('ed25519')
  const config = { devExtensions: { root, keyDirectory: keys, keyFingerprint: sha('key'), revocationPath,
    revocationCheckpointPath: revocationPath + '.checkpoint',
    extensions: { storeRoot, publicKeyPath, revocationPublicKeyPath: publicKeyPath, trustDomain: 'local-authoring' } } }
  t.mock.property(process, 'platform', 'win32')
  setHostPython(t, 'python.exe')
  assert.equal(devAuthority({}), undefined)
  assert.throws(() => devAuthority(config), windowsPrivate)
  await assert.rejects(initializeExtensionSigningKey(keys, storeRoot), windowsPrivate)
  await assert.rejects(readExtensionSigningKey(keys), windowsPrivate)
  await assert.rejects(snapshotIO(() => ensurePrivateDirectory(storeRoot)), windowsPrivate)
  await assert.rejects(readMetadata(publicKeyPath, { mode: 0o600 }), windowsPrivate)
  assert.throws(() => revocationFormat.checkHostDirectory(revocationPath), windowsPrivate)
  assert.throws(() => RevocationReader.open(revocationPath, publicKey), windowsPrivate)
  await assert.rejects(withRegistryLock(join(root, '.registry.lock'), () => assert.fail('unverified lock')),
    { code: 'LOCK_UNAVAILABLE' })
  assert.deepEqual(await readdir(root), [])
})

test('Windows authority pins the token SID and reads private data in the helper', async t => {
  const root = join(tmpdir(), 'mock-extension-storage')
  const keyDirectory = join(root, 'keys')
  const storeRoot = join(root, 'store')
  const publicKeyPath = join(root, 'ed25519-public.pem')
  const revocationPath = extensionRevocationPath(storeRoot)
  const config = { devExtensions: { root, keyDirectory, keyFingerprint: sha('key'), revocationPath,
    revocationCheckpointPath: revocationPath + '.checkpoint',
    extensions: { storeRoot, publicKeyPath, revocationPublicKeyPath: publicKeyPath, trustDomain: 'local-authoring' } } }
  let sid = windowsSid
  let status = 0
  const calls = mockWindowsStorage(t, ({ op, path, kind }) => {
    if (op === 'verify') assert.deepEqual({ path, kind }, { path: root, kind: 'directory' })
    if (op === 'read') assert.equal(path, publicKeyPath)
    return { status, sid, ...(op === 'read' && status === 0 && { bytes: Buffer.from('private') }) }
  })
  const authorization = devAuthority(config)
  const workspace = join(tmpdir(), 'mock-extension-workspace')
  assert.equal(authorization.approvedBy, 'local-sid:' + windowsSid)
  assert.doesNotThrow(() => authorization.authorize(workspace))
  assert.deepEqual(await readMetadata(publicKeyPath, { mode: 0o600 }), Buffer.from('private'))
  sid = 'S-1-5-21-43'
  assert.throws(() => authorization.authorize(workspace), { code: 'APPROVAL_REQUIRED' })
  status = 1
  assert.throws(() => authorization.authorize(workspace), windowsPrivate)
  assert.equal(calls.callCount(), 5)
})

test('Windows active state treats only confirmed absence as empty', async t => {
  const root = await realpath(tmpdir())
  let status = 4
  const bytes = Buffer.from(canonical({ format: 'gis.extension.active.v1', extensions: {} }))
  mockWindowsStorage(t, request => {
    assert.deepEqual(request, { op: 'read', path: join(root, 'active.json'), private: true,
      optional: true, maxBytes: 16 * 2 ** 20, size: 0 })
    return status === 0 ? { bytes } : { status }
  })
  assert.deepEqual((await readExtensionActive(root)).extensions, {})
  status = 0
  assert.deepEqual((await readExtensionActive(root)).extensions, {})
  status = 1
  await assert.rejects(readExtensionActive(root), windowsPrivate)
})

test('Windows revocations append to the private journals before replacing the checkpoint', t => {
  const path = join(tmpdir(), 'mock-store.revocations.jsonl')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const files = new Map()
  const changes = []
  mockWindowsStorage(t, ({ op, path: file, target }, bytes) => {
    switch (op) {
      case 'ensure':
      case 'verify':
        return {}
      case 'read':
        return files.has(file) ? { bytes: files.get(file) } : { status: 1 }
      case 'write':
        assert(!files.has(file))
        files.set(file, bytes)
        break
      case 'append':
        files.set(file, Buffer.concat([files.get(file), bytes]))
        break
      case 'move':
        files.set(join(dirname(file), target), files.get(file))
        files.delete(file)
        break
      default:
        assert.fail(op)
    }
    changes.push([op, file])
    return {}
  })
  const before = RevocationStore.initialize(path, publicKey)
  const writer = RevocationStore.open(path, publicKey)
  assert.deepEqual(writer.checkpoint, before)
  changes.length = 0
  const { checkpoint } = writer.revoke({ by: 'trustDomain', value: 'local-authoring' }, privateKey)
  assert.equal(checkpoint.sequence, 1)
  assert.deepEqual(changes, [
    ['append', path], ['write', path + '.checkpoint.next'], ['append', revocationFormat.hostFloor(path)],
    ['append', path + '.floor'], ['move', path + '.checkpoint.next'],
  ])
  assert.deepEqual(RevocationReader.open(path, publicKey).checkpoint, checkpoint)
})

test('Windows registry lock excludes a second writer and releases after a failed operation', async t => {
  const lock = join(tmpdir(), '.registry.lock')
  let held = false
  mockWindowsStorage(t, request => {
    assert.equal(request.path, lock)
    if (request.op === 'write') {
      assert.equal(request.replace, false)
      if (held) return { status: 3 }
      held = true
    } else {
      assert.deepEqual(request, { op: 'remove', path: lock, directory: false, recursive: false, optional: false, size: 0 })
      assert(held)
      held = false
    }
    return {}
  })
  const failure = new Error('operation failed')
  await assert.rejects(withRegistryLock(lock, async () => {
    await assert.rejects(withRegistryLock(lock, () => assert.fail('second writer')), { code: 'LOCK_UNAVAILABLE' })
    throw failure
  }), failure)
  assert.equal(held, false)
  assert.equal(await withRegistryLock(lock, async () => 42), 42)
})

test('an existing private store directory rejects group access and symbolic links', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'extension-permissions-'))
  t.after(() => removeFixture(root))
  const store = join(root, 'store')
  await ensurePrivateDirectory(store)
  assert.equal((await lstat(store)).mode & 0o777, 0o700)
  const alias = join(root, 'alias')
  await symlink(store, alias)
  await assert.rejects(ensurePrivateDirectory(alias), { code: 'INVALID_PAYLOAD' })
  await chmod(store, 0o750)
  await assert.rejects(ensurePrivateDirectory(store), { code: 'INVALID_PAYLOAD' })
})

test('content-addressed publication is immutable, idempotent, and independent of activation', async t => {
  const { store, root, source, publish } = await fixture(t)
  const [first, second] = await Promise.all([publish(), publish()])
  assert.deepEqual(second, first)
  const inode = (await lstat(first.snapshotDirectory)).ino
  assert.equal((await lstat(first.snapshotDirectory)).mode & 0o777, 0o500)
  assert.equal((await lstat(join(first.payloadDirectory, 'gis/worker.py'))).mode & 0o777, 0o400)
  const third = await publish({ version: '2', kind: 'codec', image_profile: 'sci' })
  assert.notEqual(snapshotId(third), snapshotId(first))
  assert.equal((await lstat(first.snapshotDirectory)).ino, inode)
  await assert.rejects(store.verifySnapshot(snapshotId(first)), { code: 'ACTIVE_NOT_FOUND' })
  assert.deepEqual((await readdir(join(root, 'snapshots'))).sort(), [snapshotId(first), snapshotId(third)].sort())
  assert.deepEqual((await store.readActive()).extensions, {})
  await writeFile(join(source, 'gis/worker.py'), 'def run(): return 2\n')
  await assert.rejects(publish(), { code: 'AUDIT_REQUIRED' })
  assert.equal(await readFile(join(first.payloadDirectory, 'gis/worker.py'), 'utf8'), 'def run(): return 1\n')
  assert.equal((await readdir(join(root, 'snapshots'))).length, 2)
})

test('active pointer replacement gives readers whole generations and preserves rollback and other extensions', async t => {
  const { store, trust, root, publish } = await fixture(t)
  const first = snapshotId(await publish())
  const second = snapshotId(await publish({ version: '2' }))
  const other = snapshotId(await publish({ extension_id: 'other-layer', kind: 'codec' }))
  const reader = new ExtensionSnapshotStore(root, trust.pem)
  await store.activate('layer-qc', first)
  const oldFile = await open(join(root, 'active.json'), 'r')
  try {
    const switched = store.activate('layer-qc', second)
    const observations = await Promise.all(Array.from({ length: 24 }, () => reader.readActive()))
    await switched
    for (const { extensions } of observations) {
      assert([first, second].includes(extensions['layer-qc'].snapshot_id))
      assert.deepEqual(extensions['layer-qc'].previous_snapshot_ids,
        extensions['layer-qc'].snapshot_id === first ? [] : [first])
    }
    assert.equal(JSON.parse(await oldFile.readFile('utf8')).extensions['layer-qc'].snapshot_id, first)
  } finally {
    await oldFile.close()
  }
  const writers = await Promise.allSettled([reader.activate('other-layer', other), store.activate('layer-qc', first)])
  assert(writers.some(result => result.status === 'fulfilled'))
  for (const result of writers) if (result.status === 'rejected') assert.equal(result.reason.code, 'ACTIVE_BUSY')
  if (writers[0].status === 'rejected') await reader.activate('other-layer', other)
  if (writers[1].status === 'rejected') await store.activate('layer-qc', first)
  await store.setEnabled('layer-qc', false)
  assert.equal(await reader.resolveActive('layer-qc'), undefined)
  assert.equal((await store.rollback('layer-qc')).snapshot_id, second)
  assert.equal(await reader.resolveActive('layer-qc'), undefined)
  await reader.setEnabled('layer-qc', true)
  assert.equal(snapshotId(await store.resolveActive('layer-qc')), second)
  assert.equal(snapshotId(await store.resolveActive('other-layer')), other)
  const before = await readFile(join(root, 'active.json'))
  await assert.rejects(store.activate('layer-qc', other), { code: 'INVALID_ACTIVE' })
  const lock = join(root, '.active.lock')
  await mkdir(lock)
  await assert.rejects(store.setEnabled('layer-qc', false), { code: 'ACTIVE_BUSY' })
  await rm(lock, { recursive: true })
  assert.deepEqual(await readFile(join(root, 'active.json')), before)
  assert.deepEqual((await readdir(root)).sort(), ['active.json', 'snapshots'])
})

test('inventory discovers every installed selection and projects only safe audit metadata', async t => {
  const { root, store, keys, trust, publish, input } = await fixture(t)
  assert.deepEqual(await store.readInventory(), [])
  const revoked = snapshotId(await publish())
  const disabled = snapshotId(await publish({ extension_id: 'disabled-layer', approval: {
    ...input.approval, approval_note: root, external_bundle: {
      trustDomain: 'local-authoring', snapshot_id: sha('bundle'), manifest_sha256: sha('manifest'), key_fingerprint: null,
    },
  } }))
  const mounted = snapshotId(await publish({ extension_id: 'active-layer' }))
  await publish({ extension_id: 'publication-only' })
  await store.activate('layer-qc', revoked)
  await store.activate('disabled-layer', disabled, false)
  await store.activate('active-layer', mounted)
  const log = RevocationStore.open(extensionRevocationPath(root), createPublicKey(trust.pem))
  const authority = await readExtensionSigningKey(keys)
  log.revoke({ by: 'snapshotId', value: revoked, trustDomain: 'local-authoring' }, authority)
  const inventory = await new ExtensionSnapshotStore(root, trust.pem).readInventory()
  const row = (extensionId, snapshotId, source, enabled, revoked) => ({
    extensionId, displayName: extensionId, snapshotId, source, trustDomain: 'local-authoring',
    installed: true, ready: !revoked, enabled, mounted: enabled && !revoked, revoked,
    createdAt: '2026-01-01T00:00:00.000Z', approvedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.deepEqual(inventory, [
    row('active-layer', mounted, 'authored', true, false),
    row('disabled-layer', disabled, 'imported', false, false),
    row('layer-qc', revoked, 'authored', true, true),
  ])
  assert(Object.isFrozen(inventory) && inventory.every(Object.isFrozen))
})

test('uninstall requires the selected snapshot and preserves its payload and append-only revocations', async t => {
  const { root, store, keys, trust, publish } = await fixture(t)
  const id = 'layer-qc'
  const first = await publish()
  const second = await publish({ version: '2' })
  const other = snapshotId(await publish({ extension_id: 'other-layer' }))
  const pinned = snapshotId(second)
  await store.activate(id, snapshotId(first))
  await store.activate(id, pinned)
  await store.activate('other-layer', other)
  const path = extensionRevocationPath(root)
  const log = RevocationStore.open(path, createPublicKey(trust.pem))
  const authority = await readExtensionSigningKey(keys)
  const owner = new ExtensionSnapshotStore(root, trust.pem, { trustDomain: 'local-authoring', revocations: log })
  await owner.revoke(id, pinned, authority, () => {})
  const history = await readFile(path)
  const checkpoint = await readFile(path + '.checkpoint')
  const before = await owner.readActive()
  await assert.rejects(owner.uninstall(id), { code: 'INVALID_ACTIVE' })
  await assert.rejects(owner.uninstall(id, snapshotId(first), () => assert.fail('stale pin reached authorization')),
    { code: 'INVALID_ACTIVE' })
  const refused = new Error('authorization withdrawn')
  await assert.rejects(owner.uninstall(id, pinned, () => { throw refused }), error => error === refused)
  assert.deepEqual(await owner.readActive(), before)
  let rechecked = false
  assert.equal(await owner.uninstall(id, pinned, async () => {
    await assert.rejects(store.uninstall(id, pinned), { code: 'ACTIVE_BUSY' })
    rechecked = true
  }), true)
  assert.equal(rechecked, true)
  assert.deepEqual((await owner.readInventory()).map(row => row.snapshotId), [other])
  await assert.rejects(owner.uninstall(id, pinned), { code: 'INVALID_ACTIVE' })
  for (const snapshot of [first, second]) {
    assert.equal(await readFile(join(snapshot.payloadDirectory, 'gis/worker.py'), 'utf8'), 'def run(): return 1\n')
  }
  assert.deepEqual(await readFile(path), history)
  assert.deepEqual(await readFile(path + '.checkpoint'), checkpoint)
  const reader = new ExtensionSnapshotStore(root, trust.pem)
  assert.equal((await reader.inspectSnapshot(pinned, { mode: 'historical-audit' })).revoked, true)
  await assert.rejects(reader.activate(id, pinned), { code: 'REVOKED' })
})

test('workbench uninstall binds approval to its original snapshot across a concurrent replacement', async t => {
  const { parent, root, keys, store, trust, publish } = await fixture(t)
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'extension-session-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const publicKeyPath = join(parent, 'ed25519-public.pem')
  await writeFile(publicKeyPath, trust.pem, { mode: 0o600 })
  const id = 'layer-qc'
  const first = snapshotId(await publish())
  const second = snapshotId(await publish({ version: '2' }))
  await store.activate(id, first)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const agent = { id: 'owner', session: { id: 'owner', header: { cwd } } }
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined, turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) })
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: cwd, mode: 'workspace-write' }) })
  const tools = new Map()
  ctx.provide('tools', {
    get: name => tools.get(name),
    register(tool) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
  })
  const revocationPath = extensionRevocationPath(root)
  const creation = new Creation(ctx, { devExtensions: {
    root: parent, keyDirectory: keys, keyFingerprint: trust.fingerprint,
    revocationPath, revocationCheckpointPath: revocationPath + '.checkpoint',
    extensions: { storeRoot: root, publicKeyPath, revocationPublicKeyPath: publicKeyPath, trustDomain: 'local-authoring' },
  } })
  const dispose = ctx.get('gisExtensionAuthoring').bindWorkbench(ctx)
  t.after(dispose)
  let approvals = 0
  ctx.provide('approval', {
    overrideOf: () => undefined,
    async request() {
      approvals++
      if (approvals === 1) await store.activate(id, second)
      return 'allowed-once'
    },
  })
  const uninstall = (expectedSnapshotId, callId) => tools.get('gis_extension_manage').execute({
    action: 'uninstall', extension_id: id, expectedSnapshotId,
  }, { agent, callId, signal: t.signal })
  assert.deepEqual((await creation.listExtensions(agent)).map(row => row.snapshotId), [first])
  await assert.rejects(creation.listExtensions({ ...agent }), { code: 'APPROVAL_REQUIRED' })
  assert.equal((await uninstall(undefined, 'missing')).success, false)
  assert.equal(approvals, 0)
  const stale = await uninstall(first, 'stale')
  assert.equal(stale.success, false)
  assert.equal(stale.readback.code, 'INVALID_ACTIVE')
  assert.deepEqual((await creation.listExtensions(agent)).map(row => row.snapshotId), [second])
  const removed = await uninstall(second, 'current')
  assert.equal(removed.success, true, JSON.stringify(removed.readback))
  assert.equal(removed.readback.installed, false)
  assert.equal(approvals, 2)
  assert.deepEqual(await creation.listExtensions(agent), [])
})

test('verifiers check the exact Ed25519 message, fingerprint, and language-neutral payload digest', async t => {
  const { root, parent, trust, publish } = await fixture(t)
  const snapshot = await publish()
  const manifest = await readFile(join(snapshot.snapshotDirectory, 'manifest.json'))
  const signature = JSON.parse(await readFile(join(snapshot.snapshotDirectory, 'signature.json'), 'utf8'))
  const publicKey = createPublicKey(trust.pem)
  assert.equal(signature.key_fingerprint, sha(publicKey.export({ format: 'der', type: 'spki' })))
  assert.equal(signature.key_fingerprint, trust.fingerprint)
  assert.equal(signature.manifest_sha256, sha(manifest))
  assert(verify(null, manifest, publicKey, Buffer.from(signature.signature, 'hex')))
  const pythonDigest = execFileSync('python3', ['-B', '-c', [
    'import hashlib, json, sys',
    'manifest = json.load(sys.stdin)',
    'files = json.dumps(manifest["files"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)',
    'print(hashlib.sha256(files.encode("utf8")).hexdigest())',
  ].join('\n')], { input: manifest, encoding: 'utf8' }).trim()
  assert.equal(pythonDigest, snapshot.manifest.payload_sha256)
  const wrong = await initializeExtensionSigningKey(join(parent, 'unrelated-key-fixture'), root)
  await assert.rejects(verifyExtensionSnapshot(snapshot.snapshotDirectory, wrong.pem), { code: 'SIGNATURE_INVALID' })
  assert.deepEqual(await verifyExtensionSnapshot(snapshot.snapshotDirectory, trust.pem), snapshot.manifest)
})

test('tampered bytes, added entries, missing files, and corrupt metadata fail closed', async t => {
  const { store, root, publish } = await fixture(t)
  const snapshot = await publish()
  const tampered = await publish({ version: '2' })
  const id = snapshotId(snapshot)
  await store.activate('layer-qc', id)
  const activePath = join(root, 'active.json')
  const active = await readFile(activePath)
  const path = join(tampered.payloadDirectory, 'gis/worker.py')
  await chmod(path, 0o600)
  await writeFile(path, 'def run(): return 2\n')
  await assert.rejects(store.activate('layer-qc', snapshotId(tampered)), { code: 'INVALID_PAYLOAD' })
  await assert.rejects(publish({ version: '2' }), { code: 'INVALID_PAYLOAD' })
  assert.deepEqual(await readFile(activePath), active)
  const extra = join(snapshot.payloadDirectory, 'extra')
  await chmod(snapshot.payloadDirectory, 0o700)
  await writeFile(extra, 'extra')
  await assert.rejects(store.resolveActive('layer-qc'), { code: 'INVALID_PAYLOAD' })
  await rm(extra)
  await mkdir(extra)
  await assert.rejects(store.verifySnapshot(id), { code: 'INVALID_PAYLOAD' })
  await rm(extra, { recursive: true })
  await chmod(join(snapshot.payloadDirectory, 'gis'), 0o700)
  await rm(join(snapshot.payloadDirectory, 'gis/worker.py'))
  await assert.rejects(store.verifySnapshot(id), { code: 'INVALID_PAYLOAD' })
  const signaturePath = join(snapshot.snapshotDirectory, 'signature.json')
  const signature = JSON.parse(await readFile(signaturePath, 'utf8'))
  await chmod(signaturePath, 0o600)
  await writeFile(signaturePath, canonical({ ...signature, signature: '0'.repeat(128) }))
  await assert.rejects(store.verifySnapshot(id), { code: 'SIGNATURE_INVALID' })
  await chmod(activePath, 0o600)
  await writeFile(activePath, '{"format":"gis.extension.active.v1","extensions":{"layer-qc":{"snapshot_id":"../bad","enabled":true,"previous_snapshot_ids":[]}}}')
  await assert.rejects(store.readActive(), { code: 'INVALID_ACTIVE' })
})

test('unsafe paths fail even in a manifest signed by the pinned key', async t => {
  const { store, keys, trust, publish } = await fixture(t)
  const snapshot = await publish()
  const key = createPrivateKey(await readFile(join(keys, 'ed25519-private.pem')))
  const manifest = join(snapshot.snapshotDirectory, 'manifest.json')
  const signature = join(snapshot.snapshotDirectory, 'signature.json')
  await chmod(manifest, 0o600)
  await chmod(signature, 0o600)
  for (const path of ['../out', '/absolute', 'nested/../worker.py', 'a//b', 'a\\b', 'a\0b', 'a\u0085b', 'a/', 'C:/bad']) {
    const files = [{ ...snapshot.manifest.files[0], path }, ...snapshot.manifest.files.slice(1)]
    const bytes = Buffer.from(canonical({ ...snapshot.manifest, files }))
    await writeFile(manifest, bytes)
    await writeFile(signature, canonical({
      algorithm: 'Ed25519', manifest_sha256: sha(bytes), key_fingerprint: trust.fingerprint,
      signature: sign(null, bytes, key).toString('hex'),
    }))
    await assert.rejects(store.verifySnapshot(snapshotId(snapshot)), { code: 'INVALID_MANIFEST' })
    await assert.rejects(store.verifySnapshot(path), { code: 'INVALID_MANIFEST' })
  }
})

test('payload copies reject symbolic links, hard links, and FIFOs without opening them', { timeout: 10_000 }, async t => {
  const { parent, source, store, publish } = await fixture(t)
  const external = join(parent, 'external')
  await writeFile(external, 'data')
  const path = join(source, 'foreign')
  await symlink(external, path)
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  await rm(path)
  await symlink(parent, path)
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  await rm(path)
  await link(external, path)
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  await rm(path)
  execFileSync('mkfifo', [path])
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  await rm(path)
  const snapshot = await publish()
  await chmod(join(snapshot.payloadDirectory, 'gis'), 0o700)
  const worker = join(snapshot.payloadDirectory, 'gis/worker.py')
  await rm(worker)
  await symlink(join(source, 'gis/worker.py'), worker)
  await assert.rejects(store.verifySnapshot(snapshotId(snapshot)), { code: 'INVALID_PAYLOAD' })
  await rm(worker)
  execFileSync('mkfifo', [worker])
  await assert.rejects(store.verifySnapshot(snapshotId(snapshot)), { code: 'INVALID_PAYLOAD' })
})

test('private keys stay in their dedicated directory and payload secret files are refused', async t => {
  const { parent, keys, root, source, trust, store, input, publish } = await fixture(t)
  const privateKey = join(keys, 'ed25519-private.pem')
  assert.equal((await lstat(keys)).mode & 0o777, 0o700)
  assert.equal((await lstat(privateKey)).mode & 0o777, 0o600)
  assert.deepEqual(await initializeExtensionSigningKey(keys, root), trust)
  await assert.rejects(initializeExtensionSigningKey(join(root, 'snapshots/keys'), root), { code: 'KEY_INVALID' })
  await assert.rejects(store.publishSnapshot(input, parent, keys), { code: 'KEY_INVALID' })
  await assert.rejects(store.publishSnapshot(input, source, join(source, 'keys')), { code: 'KEY_INVALID' })
  for (const name of ['.env', '.ENV.local', 'settings.env', 'id_ed25519', 'secret.key']) {
    const path = join(source, name)
    await writeFile(path, 'sensitive')
    await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
    await rm(path)
  }
  const disguised = join(source, 'notes.txt')
  await copyFile(privateKey, disguised)
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  const key = createPrivateKey(await readFile(privateKey))
  await writeFile(disguised, key.export({ type: 'pkcs8', format: 'der' }))
  await assert.rejects(publish(), { code: 'INVALID_PAYLOAD' })
  await rm(disguised)
  await assert.rejects(publish({ contract: { secret: await readFile(privateKey, 'utf8') } }), { code: 'INVALID_MANIFEST' })
  await chmod(privateKey, 0o644)
  await assert.rejects(publish(), { code: 'KEY_INVALID' })
  await assert.rejects(initializeExtensionSigningKey(keys, root), { code: 'KEY_INVALID' })
  await chmod(privateKey, 0o600)
  const snapshot = await publish()
  assert.deepEqual((await readdir(snapshot.snapshotDirectory)).sort(), ['manifest.json', 'payload', 'signature.json'])
  assert(!JSON.stringify(snapshot).includes('PRIVATE KEY'))
})

test('only active snapshots execute, resume checks the approved manifest, and audit exposes no paths', async t => {
  const { root, keys, trust, publish, store } = await fixture(t)
  const first = await publish()
  const id = snapshotId(first)
  const next = snapshotId(await publish({ version: '2' }))
  const expectedManifestSha256 = sha(canonical(first.manifest))
  const resume = { mode: 'approval-resume', expectedManifestSha256 }
  const audit = { mode: 'historical-audit' }
  const decision = async (reader, active, revoked) => {
    if (active && !revoked) assert.deepEqual(await reader.verifySnapshot(id), first)
    else await assert.rejects(reader.verifySnapshot(id), { code: revoked ? 'REVOKED' : 'ACTIVE_NOT_FOUND' })
    if (revoked) await assert.rejects(reader.inspectSnapshot(id, resume), { code: 'REVOKED' })
    else {
      const approved = await reader.inspectSnapshot(id, resume)
      assert.equal(approved.executable, false)
      assert.equal(approved.manifestSha256, expectedManifestSha256)
      assert(!('snapshotDirectory' in approved))
      for (const digest of [undefined, id, first.manifest.payload_sha256])
        await assert.rejects(reader.inspectSnapshot(id, { ...resume, expectedManifestSha256: digest }), { code: 'APPROVAL_REQUIRED' })
    }
    const evidence = await reader.inspectSnapshot(id, audit)
    assert.equal(evidence.revoked, revoked)
    assert.equal(evidence.executable, false)
    assert.equal(evidence.trustDomain, 'local-authoring')
    assert(Object.isFrozen(evidence) && Object.isFrozen(evidence.checkpoint))
    for (const field of ['payloadDirectory', 'snapshotDirectory', 'manifest', 'files']) assert(!(field in evidence))
    await assert.rejects(reader.inspectSnapshot(id, { mode: 'execution', activeSnapshotId: id }), { code: 'APPROVAL_REQUIRED' })
  }
  await decision(store, false, false)
  await store.activate('layer-qc', id)
  await decision(store, true, false)
  await store.setEnabled('layer-qc', false)
  await decision(store, false, false)
  await store.setEnabled('layer-qc', true)
  const log = RevocationStore.open(extensionRevocationPath(root), createPublicKey(trust.pem))
  const key = createPrivateKey(await readFile(join(keys, 'ed25519-private.pem')))
  log.revoke({ by: 'snapshotId', value: id, trustDomain: 'local-authoring' }, key)
  await assert.rejects(store.verifySnapshot(id), { code: 'REVOCATION_INVALID' })
  const other = root + '.other'
  const authority = createPublicKey(trust.pem)
  const replacement = new RevocationStore(other, authority, RevocationStore.initialize(other, authority))
  assert.throws(() => new ExtensionSnapshotStore(root, trust.pem,
    { trustDomain: 'local-authoring', revocations: replacement }), { code: 'REVOCATION_INVALID' })
  const reader = new ExtensionSnapshotStore(root, trust.pem, { trustDomain: 'local-authoring', revocations: log })
  await decision(reader, true, true)
  await assert.rejects(reader.resolveActive('layer-qc'), { code: 'REVOKED' })
  await reader.setEnabled('layer-qc', false)
  await decision(reader, false, true)
  await assert.rejects(reader.setEnabled('layer-qc', true), { code: 'REVOKED' })
  await assert.rejects(reader.activate('layer-qc', id), { code: 'REVOKED' })
  await reader.activate('layer-qc', next)
  await assert.rejects(reader.rollback('layer-qc'), { code: 'REVOKED' })
  assert.equal(snapshotId(await reader.resolveActive('layer-qc')), next)
  log.revoke({ by: 'trustDomain', value: 'local-authoring' }, key)
  await assert.rejects(new ExtensionSnapshotStore(root, trust.pem).verifySnapshot(next), { code: 'REVOKED' })
  await rm(extensionRevocationPath(root))
  await assert.rejects(new ExtensionSnapshotStore(root, trust.pem).verifySnapshot(id), { code: 'REVOCATION_IO' })
})

test('snapshot stores adopt a verified checkpoint through their shared reader', async t => {
  const { store, trust, root, keys, publish } = await fixture(t)
  const id = snapshotId(await publish())
  await store.activate('layer-qc', id)
  const path = extensionRevocationPath(root)
  const authority = createPublicKey(trust.pem)
  const writer = RevocationStore.open(path, authority)
  const reader = RevocationReader.open(path, authority)
  const sharedTrust = { trustDomain: 'local-authoring', revocations: reader }
  const first = new ExtensionSnapshotStore(root, trust.pem, sharedTrust)
  const second = new ExtensionSnapshotStore(root, trust.pem, sharedTrust)
  const writerView = new ExtensionSnapshotStore(root, trust.pem, { ...sharedTrust, revocations: writer })
  const audit = { mode: 'historical-audit' }
  assert.equal((await second.inspectSnapshot(id, audit)).revoked, false)
  const key = createPrivateKey(await readFile(join(keys, 'ed25519-private.pem')))
  const { checkpoint } = writer.revoke({ by: 'snapshotId', value: id }, key)
  await assert.rejects(writerView.verifySnapshot(id), { code: 'REVOKED' })
  await assert.rejects(first.verifySnapshot(id), { code: 'REVOCATION_INVALID' })
  await assert.rejects(second.inspectSnapshot(id, audit), { code: 'REVOCATION_INVALID' })
  assert.deepEqual(first.refreshRevocations(), checkpoint)
  assert.deepEqual(reader.checkpoint, checkpoint)
  const evidence = await second.inspectSnapshot(id, audit)
  assert.equal(evidence.revoked, true)
  assert.deepEqual(evidence.checkpoint, checkpoint)
  await assert.rejects(first.verifySnapshot(id), { code: 'REVOKED' })
  await assert.rejects(store.verifySnapshot(id), { code: 'REVOCATION_INVALID' })
  assert.deepEqual(store.refreshRevocations(), checkpoint)
  await assert.rejects(store.verifySnapshot(id), { code: 'REVOKED' })
})

test('domain is signed and hashed and a local key cannot re-sign as a publisher or test key', async t => {
  const { publish, root, keys, trust } = await fixture(t)
  const snapshot = await publish()
  assert.equal(trust.trustDomain, 'local-authoring')
  const { snapshot_id, ...descriptor } = snapshot.manifest.descriptor
  const { payload_sha256 } = snapshot.manifest
  assert.equal(snapshot_id, sha(canonical({ descriptor, payload_sha256 })))
  const privateKey = createPrivateKey(await readFile(join(keys, 'ed25519-private.pem')))
  const path = snapshot.snapshotDirectory
  const manifestPath = join(path, 'manifest.json')
  const signaturePath = join(path, 'signature.json')
  await chmod(manifestPath, 0o600)
  await chmod(signaturePath, 0o600)
  for (const domain of ['release', 'dev-test', undefined, 'unknown']) {
    const replacement = { ...descriptor, trustDomain: domain }
    const changedId = sha(canonical({ descriptor: replacement, payload_sha256 }))
    assert.notEqual(changedId, snapshot_id)
    const bytes = Buffer.from(canonical({ ...snapshot.manifest, descriptor: { ...replacement, snapshot_id: changedId } }))
    await writeFile(manifestPath, bytes)
    await writeFile(signaturePath, canonical({
      algorithm: 'Ed25519', key_fingerprint: trust.fingerprint, manifest_sha256: sha(bytes),
      signature: sign(null, bytes, privateKey).toString('hex'),
    }))
    await assert.rejects(verifyExtensionSnapshot(path, trust.pem),
      { code: ['release', 'dev-test'].includes(domain) ? 'SIGNATURE_INVALID' : 'INVALID_MANIFEST' })
    if (domain) {
      await assert.rejects(verifyExtensionSnapshot(path, trust.pem, domain), { code: 'KEY_INVALID' })
      assert.throws(() => new ExtensionSnapshotStore(root, trust.pem, { trustDomain: domain }), { code: 'KEY_INVALID' })
    }
  }
})

test('Python verifies the exact v2 log, checkpoint, scoped ban and signed snapshot domain', async t => {
  const { root, keys, trust, publish } = await fixture(t)
  const snapshot = await publish()
  const path = extensionRevocationPath(root)
  const log = RevocationStore.open(path, createPublicKey(trust.pem))
  const key = createPrivateKey(await readFile(join(keys, 'ed25519-private.pem')))
  log.revoke({ by: 'trustDomain', value: 'dev-test' }, key)
  log.revoke({ by: 'snapshotId', value: snapshotId(snapshot), trustDomain: 'local-authoring' }, key)
  execFileSync('/usr/bin/python3', ['-B', '-c', `
import ctypes, hashlib, io, json, os, sys
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from cryptography.hazmat.primitives import serialization as ser
def sha(data):
    return hashlib.sha256(data).hexdigest()
def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
key = ser.load_pem_public_key(sys.stdin.buffer.read())
pin = json.loads(Path(sys.argv[1]+'.checkpoint').read_bytes())
raw = Path(sys.argv[1]).read_bytes()
floor = Path(sys.argv[1]+'.floor').read_bytes()
assert len(floor) == 65*(pin['sequence']+1) and floor[-65:-1].decode() == sha(canonical(pin))
header, *rows = raw.splitlines(keepends=True)
assert pin['schema'] == 'gis.plugin.checkpoint.v2' and sha(raw) == pin['logSha256']
assert pin['authority'] == sha(key.public_bytes(ser.Encoding.DER, ser.PublicFormat.SubjectPublicKeyInfo))
assert pin['sequence'] == len(rows) == 2
assert json.loads(header) == dict(schema='gis.plugin.revocations.v2', authority=pin['authority'], logId=pin['logId'])
previous = sha(header)
for index, row in enumerate(rows, 1):
    record = json.loads(row)
    signature = bytes.fromhex(record.pop('signature'))
    assert record['schema'] == 'gis.plugin.revocation.v2' and record['previous'] == previous and record['sequence'] == index
    key.verify(signature, canonical(record))
    previous = sha(row)
root = Path(sys.argv[2])
manifest = (root/'manifest.json').read_bytes()
key.verify(bytes.fromhex(json.loads((root/'signature.json').read_bytes())['signature']), manifest)
descriptor = json.loads(manifest)['descriptor']
assert record['target'] == dict(by='snapshotId', value=descriptor['snapshot_id'], trustDomain=descriptor['trustDomain'])

sys.path.insert(0, sys.argv[3])
import extension
extension.WINDOWS = True
if hasattr(os, 'getuid'):
    del os.getuid
calls = []
class Storage:
    def __init__(self, stack):
        stack.callback(calls.append, 'closed')
    def child(self, parent, name, directory):
        calls.append((parent, name, directory))
        raise extension.Refusal('PATH_DENIED')
extension._WindowsStorage = Storage
extension.storage_parent = lambda storage, path, private: ('pinned-parent', path.name)
try:
    with ExitStack() as stack:
        extension.private_directory(stack, Path('private-stage'), 'CONFIG')
except extension.Refusal as error:
    assert str(error) == 'CONFIG'
else:
    raise AssertionError('unsafe Windows stage was admitted')
assert calls == [('pinned-parent', 'private-stage', True), 'closed']

def create_job(attributes, name):
    return 'job'
def configure_job(job, mode, config, size):
    limits = ctypes.cast(config, ctypes.POINTER(extension.JobMemoryLimits)).contents
    assert (job, mode, size) == ('job', 9, ctypes.sizeof(extension.JobMemoryLimits))
    assert (limits.basic.flags, limits.process_memory) == (0x100, 256 << 20)
    calls.append('limited')
    return True
def assign_job(job, process):
    assert (job, process) == ('job', 'process')
    calls.append('assigned')
    return True
kernel = SimpleNamespace(CreateJobObjectW=create_job, SetInformationJobObject=configure_job,
                         AssignProcessToJobObject=assign_job, GetCurrentProcess=lambda: 'process',
                         CloseHandle=lambda job: calls.append('job-closed'))
class AuditStorage:
    def __init__(self, stack):
        self.stack, self.kernel = stack, kernel
    def child(self, parent, name, directory, read=False):
        calls.append((name, directory, read))
        return name, 0
extension._WindowsStorage = AuditStorage
extension.storage_parent = lambda storage, path: ('pinned-parent', Path(path).name)
extension.storage_read = lambda *args: manifest
with redirect_stdout(io.StringIO()) as output:
    extension.audit_on_windows(sys.argv[4], str(root), 'gis/worker.py', 'run', sha(manifest))
assert json.loads(output.getvalue())['findings'][0]['rule'] == 'ENTRYPOINT'
assert ('worker.py', False, True) in calls
assert calls[-3:] == ['limited', 'assigned', 'job-closed']
`, path, snapshot.snapshotDirectory, fileURLToPath(new URL('../../sandbox-runner/host', import.meta.url)),
    fileURLToPath(new URL('../host/audit.py', import.meta.url))],
  { input: trust.pem })
})
