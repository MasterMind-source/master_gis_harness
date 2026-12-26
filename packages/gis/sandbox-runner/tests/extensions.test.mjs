/** Run signed, read-only extension imports through both production launchers. */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import './isolated-broker.mjs'
import { RevocationStore } from '../../agent-plugin-creation/src/revocation.ts'
import { extensionRevocationPath, usesOci, withSandbox } from '../src/index.ts'

const hash = data => createHash('sha256').update(data).digest('hex')
const canonical = data => JSON.stringify(data, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

function setup(t, profile) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-extension-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const revocationKey = generateKeyPairSync('ed25519').publicKey
  const store = join(root, 'store')
  const trust = {
    trustDomain: 'local-authoring',
    keyFingerprint: hash(publicKey.export({ type: 'spki', format: 'der' })),
    revocationPublicKeyPem: revocationKey.export({ type: 'spki', format: 'pem' }),
    revocationCheckpoint: RevocationStore.initialize(extensionRevocationPath(store), revocationKey),
  }
  const source = 'def run(): return 42\n'
  const files = [{ path: 'sample/operator.py', size_bytes: Buffer.byteLength(source), sha256: hash(source) }]
  const payload_sha256 = hash(canonical(files))
  const created_at = '2026-01-01T00:00:00Z'
  const descriptor = {
    extension_id: 'sample', version: '1', kind: 'operator', image_profile: profile, created_at, trustDomain: trust.trustDomain,
    entrypoint: { runtime: 'python', module: 'sample.operator', callable: 'run' },
    schema: {}, contract: {}, capability_tags: ['science'],
    approval: { payload_sha256, review_digest: hash('review'), approved_at: created_at, approved_by: 'tester' },
  }
  const snapshot_id = hash(canonical({ descriptor, payload_sha256 }))
  const snapshotDirectory = join(store, 'snapshots', snapshot_id)
  mkdirSync(join(snapshotDirectory, 'payload/sample'), { recursive: true })
  writeFileSync(join(snapshotDirectory, 'payload', files[0].path), source)
  writeFileSync(join(store, 'active.json'), canonical({
    format: 'gis.extension.active.v1',
    extensions: { sample: { snapshot_id, enabled: true, previous_snapshot_ids: [] } },
  }), { mode: 0o600 })
  const raw = canonical({ format: 'gis.extension.snapshot.v1', descriptor: { ...descriptor, snapshot_id }, files, payload_sha256 })
  const manifest_sha256 = hash(raw)
  writeFileSync(join(snapshotDirectory, 'manifest.json'), raw)
  writeFileSync(join(snapshotDirectory, 'signature.json'), canonical({
    algorithm: 'Ed25519', manifest_sha256, signature: sign(null, Buffer.from(raw), privateKey).toString('hex'),
    key_fingerprint: trust.keyFingerprint,
  }))
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
  const worker = join(import.meta.dirname, 'extension_worker.py')
  return { root, worker, inputs: [], inputBytes: 1024, outputBytes: 2 ** 24, stdoutBytes: 8192,
    image: profile === 'sci' ? 'sci' : 'gis-oci-cpu',
    extensionSnapshot: { snapshotDirectory, snapshot_id, publicKeyPem, manifest_sha256, trust } }
}

function clean(root) {
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.gis-task-')), [])
}

test('offline sci v9 worker imports the scientific stack and blocks untrusted loads', async t => {
  const spec = setup(t, 'sci')
  assert.equal(usesOci(spec.image), true)
  const names = ['PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONINSPECT', 'PYTHONUSERBASE', 'EXAMPLE_API_KEY']
  for (const name of names) {
    const previous = process.env[name]
    process.env[name] = '/untrusted'
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  const result = await withSandbox(spec, AbortSignal.timeout(30000), job => job.run({ science: true, names }))
  assert.equal(result.stdout.trim(), '42')
  clean(spec.root)
})

test('concurrent CPU tasks keep independent copies across a shared source change', async t => {
  const spec = setup(t, 'cpu')
  spec.memoryTierGiB = 1
  const original = join(spec.extensionSnapshot.snapshotDirectory, 'payload/sample/operator.py')
  const signal = AbortSignal.timeout(15000)
  await assert.rejects(withSandbox(spec, signal, async first => {
    await withSandbox(spec, signal, async second => {
      const copies = [first, second].map(job => join(job.input, '../extension/sample/operator.py'))
      assert.equal(new Set([...copies, original].map(path => statSync(path).ino)).size, 3)
      writeFileSync(original, 'raise RuntimeError()')
      const results = await Promise.all([first.run({}), second.run({})])
      for (const result of results) assert.equal(result.stdout.trim(), '42')
      chmodSync(copies[1], 0o600)
      writeFileSync(copies[1], readFileSync(copies[0], 'utf8').replace('42', '99'))
      await second.run({})
    })
  }), { code: 'INVALID_PAYLOAD' })
  clean(spec.root)
})

test('failed signature verification cleans staging before adapter admission', async t => {
  const spec = setup(t, 'cpu')
  spec.extensionSnapshot.manifest_sha256 = '0'.repeat(64)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), () => assert.fail()), { code: 'SIGNATURE_INVALID' })
  clean(spec.root)
})

test('a worker without an extension also rejects pickle and generated secret inputs', async t => {
  const spec = setup(t, 'cpu')
  delete spec.extensionSnapshot
  spec.worker = join(spec.root, 'worker.py')
  writeFileSync(spec.worker, "import pickle\npickle.loads(b'N.')\n")
  const signal = AbortSignal.timeout(5000)
  await assert.rejects(withSandbox(spec, signal, job => job.run({})), { code: 'PROCESS_FAILED' })
  await assert.rejects(withSandbox(spec, signal, async job => {
    await job.prepare('data', '-----BEGIN PRIVATE KEY-----')
    await job.run({})
  }), { code: 'SECRET_DENIED' })
  clean(spec.root)
})
