/** Local authoring custody and production dependency isolation. */
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { chmodSync, globSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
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

test('the launcher rejects developer key custody on Windows before accessing storage', t => {
  const root = instance(t)
  t.mock.property(process, 'platform', 'win32')
  const unverified = { code: 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED' }
  assert.throws(() => initializeDevExtensionStorage(root, [dev], true), unverified)
  assert.throws(() => initializeDevExtensionStorage(join(root, 'missing'), [dev], true), unverified)
  assert.deepEqual(readdirSync(root), [])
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
