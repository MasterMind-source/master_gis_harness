import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import {
  chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  ExtensionSnapshotStore, initializeExtensionSigningKey, inspectExtensionPayload, verifyExtensionSnapshot,
} from '../src/lifecycle.ts'
import { canonical } from '../src/integrity.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const snapshotId = snapshot => snapshot.manifest.descriptor.snapshot_id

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
  assert.deepEqual(await store.verifySnapshot(snapshotId(first)), first)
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
