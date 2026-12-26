import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  confirmAndMountExtension, exportExtensionBundle, ExtensionSnapshotStore, importExternalExtensionBundle,
  extensionRevocationPath, initializeExtensionSigningKey, inspectExtensionPayload, RevocationStore, runExtensionTrial,
} from '../src/index.ts'
import { canonical, sha } from '../src/integrity.ts'

const code = `from pathlib import Path

def run(request):
    assert Path(__file__).resolve() == Path('/extension/worker.py')
    value = int(Path(request['inputs']['input.txt']).read_text()) + request['params']['delta']
    return {'value': {'total': value}, 'files': []}
`
const approval = { confirmed: true, approvedBy: 'reviewer', approvalNote: 'Checked the offline result' }
const idOf = snapshot => snapshot.manifest.descriptor.snapshot_id

async function clean(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await clean(join(path, name))
  }
  await rm(path, { recursive: true })
}

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'creation-mode-'))
  const source = join(root, 'source')
  const temp = join(root, 'temp')
  await mkdir(source)
  await mkdir(temp)
  await writeFile(join(source, 'worker.py'), code)
  await writeFile(join(source, 'sample.bin'), Buffer.from([0, 1, 2, 255]))
  const env = { TMPDIR: temp, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite') }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      assert.deepEqual(await readdir(temp), [])
    } finally {
      await clean(root)
    }
  })
  const descriptor = {
    extension_id: 'terrain-check', version: '1', kind: 'operator', capability_tags: ['terrain:check'],
    entrypoint: { runtime: 'python', module: 'worker', callable: 'run' },
    schema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] },
    contract: { output_schema: { type: 'object', properties: { total: { type: 'integer' } }, required: ['total'] } },
    image_profile: 'cpu', created_at: '2026-12-20T01:00:00Z',
  }
  return {
    root, source, descriptor,
    sample: { params: { delta: 2 }, inputs: { 'input.txt': '40' } },
    target: { storeRoot: join(root, 'store'), keyDirectory: join(root, 'keys') },
  }
}

async function publishFixture(store, keys, source, descriptor) {
  const { payload_sha256 } = await inspectExtensionPayload(source)
  return store.publishSnapshot({
    ...descriptor,
    approval: {
      approved_by: 'fixture-approver', approved_at: descriptor.created_at, review_digest: sha('fixture'), payload_sha256,
    },
  }, source, keys)
}

async function foreignBundle({ root, source, descriptor }, destination = join(root, 'transfer')) {
  const foreignRoot = join(root, 'foreign-store')
  const foreignKeys = join(root, 'foreign-keys')
  const publicKey = await initializeExtensionSigningKey(foreignKeys, foreignRoot)
  const store = new ExtensionSnapshotStore(foreignRoot, publicKey.pem)
  const snapshot = await publishFixture(store, foreignKeys, source, descriptor)
  const snapshotId = idOf(snapshot)
  await store.activate(descriptor.extension_id, snapshotId)
  const bundleDirectory = await exportExtensionBundle({
    storeRoot: foreignRoot, pinnedPublicKeyPem: publicKey.pem, snapshotId, destination,
  })
  return { bundleDirectory, snapshotId, publicKey }
}

async function assertNotPublished({ storeRoot, keyDirectory }) {
  await assert.rejects(lstat(storeRoot), { code: 'ENOENT' })
  await assert.rejects(lstat(keyDirectory), { code: 'ENOENT' })
}

test('confirmation signs and mounts an exact passing trial under the local key', async t => {
  const { source, descriptor, sample, target } = await fixture(t)
  const trial = await runExtensionTrial({ source, descriptor, ...sample })
  assert.equal(trial.passed, true, JSON.stringify(trial))
  const installed = await confirmAndMountExtension({ ...target, source, descriptor, trial, approval })
  const { snapshot, selection, publicKey } = installed
  const store = new ExtensionSnapshotStore(target.storeRoot, publicKey.pem)
  assert.deepEqual(await store.resolveActive(descriptor.extension_id), snapshot)
  assert.deepEqual(await store.readActive(), { format: 'gis.extension.active.v1', extensions: { [descriptor.extension_id]: selection } })
  assert.equal(selection.enabled, true)
  assert.deepEqual(snapshot.manifest.descriptor.approval, {
    approved_by: approval.approvedBy,
    approved_at: snapshot.manifest.descriptor.approval.approved_at,
    review_digest: trial.trial_digest,
    payload_sha256: trial.payload_sha256,
    approval_note: approval.approvalNote,
  })
  assert.deepEqual(await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot), publicKey)
  assert.equal((await lstat(snapshot.snapshotDirectory)).mode & 0o777, 0o500)
})

test('missing approval, blank reviewer, copied receipt and post-trial changes prevent any publication', async t => {
  const { source, descriptor, sample, target } = await fixture(t)
  const trial = await runExtensionTrial({ source, descriptor, ...sample })
  assert.equal(trial.passed, true, JSON.stringify(trial))
  const request = { ...target, source, descriptor, trial, approval }
  for (const decision of [undefined, { ...approval, confirmed: false }, { ...approval, approvedBy: '   ' }]) {
    await assert.rejects(confirmAndMountExtension({ ...request, approval: decision }), { code: 'APPROVAL_REQUIRED' })
  }
  await assert.rejects(confirmAndMountExtension({ ...request, trial: structuredClone(trial) }), { code: 'AUDIT_REQUIRED' })
  await assert.rejects(confirmAndMountExtension({ ...request, descriptor: { ...descriptor, version: '2' } }),
    { code: 'AUDIT_REQUIRED' })
  await writeFile(join(source, 'worker.py'), code + '# edited after trial\n')
  await assert.rejects(confirmAndMountExtension(request), { code: 'AUDIT_REQUIRED' })
  await assertNotPublished(target)
})

test('toggle, verified rollback and uninstall preserve independent snapshots and selections', async t => {
  const { target, descriptor, source } = await fixture(t)
  const publicKey = await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot)
  const store = new ExtensionSnapshotStore(target.storeRoot, publicKey.pem)
  const reader = new ExtensionSnapshotStore(target.storeRoot, publicKey.pem)
  const { extension_id: id } = descriptor
  const publish = fields => publishFixture(store, target.keyDirectory, source, { ...descriptor, ...fields })
  const first = await publish({})
  const second = await publish({ version: '2' })
  const third = await publish({ version: '3' })
  const other = await publish({ extension_id: 'other' })
  await store.activate('other', idOf(other))
  for (const snapshot of [first, second, third]) await store.activate(id, idOf(snapshot))
  assert.equal((await store.setEnabled(id, false)).enabled, false)
  assert.equal(await reader.resolveActive(id), undefined)
  assert.equal((await store.setEnabled(id, true)).enabled, true)
  assert.deepEqual(await reader.resolveActive(id), third)
  await assert.rejects(store.rollback(id, idOf(other)), { code: 'ROLLBACK_UNAVAILABLE' })
  const active = join(target.storeRoot, 'active.json')
  const before = await readFile(active)
  const signature = join(second.snapshotDirectory, 'signature.json')
  const signed = JSON.parse(await readFile(signature, 'utf8'))
  await chmod(signature, 0o600)
  await writeFile(signature, canonical({ ...signed, signature: '0'.repeat(128) }))
  await assert.rejects(store.rollback(id), { code: 'SIGNATURE_INVALID' })
  assert.deepEqual(await readFile(active), before)
  await writeFile(signature, canonical(signed))
  const worker = join(second.payloadDirectory, 'worker.py')
  await chmod(worker, 0o600)
  await writeFile(worker, code + '# edited\n')
  await assert.rejects(store.rollback(id, idOf(second)), { code: 'INVALID_PAYLOAD' })
  assert.deepEqual(await readFile(active), before)
  await writeFile(worker, code)
  assert.equal((await store.rollback(id)).snapshot_id, idOf(second))
  await store.activate(id, idOf(third))
  await store.setEnabled(id, false)
  assert.deepEqual(await store.rollback(id, idOf(first)), { snapshot_id: idOf(first), enabled: false, previous_snapshot_ids: [] })
  assert.equal(await reader.resolveActive(id), undefined)
  assert.equal(await store.uninstall(id, idOf(first)), true)
  await assert.rejects(store.uninstall(id, idOf(first)), { code: 'INVALID_ACTIVE' })
  assert.deepEqual(await reader.resolveActive('other'), other)
  await assert.rejects(reader.verifySnapshot(idOf(first)), { code: 'ACTIVE_NOT_FOUND' })
  assert.equal((await reader.inspectSnapshot(idOf(first), { mode: 'historical-audit' })).snapshotId, idOf(first))
  assert.deepEqual(await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot), publicKey)
})

test('export verifies before copying and produces deterministic public-only files', async t => {
  const { root, target, source, descriptor } = await fixture(t)
  const publicKey = await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot)
  const store = new ExtensionSnapshotStore(target.storeRoot, publicKey.pem)
  const snapshot = await publishFixture(store, target.keyDirectory, source, descriptor)
  const request = { ...target, pinnedPublicKeyPem: publicKey.pem, snapshotId: idOf(snapshot), destination: join(root, 'export') }
  await assert.rejects(exportExtensionBundle(request), { code: 'ACTIVE_NOT_FOUND' })
  await store.activate(descriptor.extension_id, idOf(snapshot))
  const first = await exportExtensionBundle(request)
  const second = await exportExtensionBundle({ ...request, destination: join(root, 'second-export') })
  const names = ['manifest.json', 'payload', 'public_key.pem', 'signature.json']
  assert.deepEqual((await readdir(first)).sort(), names)
  assert.deepEqual((await readdir(join(first, 'payload'))).sort(), ['sample.bin', 'worker.py'])
  const privateBytes = await readFile(join(target.keyDirectory, 'ed25519-private.pem'))
  for (const name of ['manifest.json', 'public_key.pem', 'signature.json', 'payload/worker.py', 'payload/sample.bin']) {
    const bytes = await readFile(join(first, name))
    assert.deepEqual(bytes, await readFile(join(second, name)))
    assert.equal(bytes.includes(privateBytes), false)
    assert.equal(bytes.includes('PRIVATE KEY'), false)
  }
  const signed = JSON.parse(await readFile(join(first, 'signature.json'), 'utf8'))
  const pem = await readFile(join(first, 'public_key.pem'), 'utf8')
  assert.equal(pem, publicKey.pem)
  assert.equal(signed.key_fingerprint, publicKey.fingerprint)
  assert(verify(null, await readFile(join(first, 'manifest.json')), createPublicKey(pem), Buffer.from(signed.signature, 'hex')))
  await assert.rejects(exportExtensionBundle(request), { code: 'BUNDLE_EXISTS' })
  const worker = join(snapshot.payloadDirectory, 'worker.py')
  await chmod(worker, 0o600)
  await writeFile(worker, 'changed')
  const rejected = join(root, 'rejected-export')
  await assert.rejects(exportExtensionBundle({ ...request, destination: rejected }), { code: 'INVALID_PAYLOAD' })
  await assert.rejects(lstat(rejected), { code: 'ENOENT' })
})

test('foreign signed import runs offline before review and installs only a new locally signed snapshot', async t => {
  const fixtureData = await fixture(t)
  const { target, sample, descriptor } = fixtureData
  const { bundleDirectory, snapshotId, publicKey: foreignKey } = await foreignBundle(fixtureData)
  const localKey = await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot)
  assert.notEqual(localKey.fingerprint, foreignKey.fingerprint)
  const expectedIdentity = {
    trustDomain: 'local-authoring', snapshot_id: snapshotId, key_fingerprint: foreignKey.fingerprint,
    manifest_sha256: sha(await readFile(join(bundleDirectory, 'manifest.json'))),
  }
  let observedTrial
  const installed = await importExternalExtensionBundle({
    ...target, bundleDirectory, enabled: false, trial: sample,
    async requestApproval(review) {
      await assert.rejects(lstat(target.storeRoot), { code: 'ENOENT' })
      assert.deepEqual(review.bundleIdentity, expectedIdentity)
      assert.deepEqual(review.descriptor, descriptor)
      assert.equal(review.trial.executed, true)
      assert.equal(review.trial.sandbox.network, 'none')
      assert.equal(review.trial.sandbox.exitCode, 0)
      assert.equal(review.trial.readback.verified, true)
      assert.deepEqual(review.trial.readback.result.value, { total: 42 })
      observedTrial = review.trial
      const original = join(bundleDirectory, 'payload/worker.py')
      await chmod(original, 0o600)
      await writeFile(original, 'modified after staging')
      return approval
    },
  })
  assert.notEqual(idOf(installed.snapshot), snapshotId)
  assert.equal(installed.snapshot.manifest.descriptor.approval.review_digest, observedTrial.trial_digest)
  assert.deepEqual(installed.snapshot.manifest.descriptor.approval.external_bundle, expectedIdentity)
  assert.equal(installed.snapshot.manifest.descriptor.approval.approved_by, approval.approvedBy)
  assert.equal(await readFile(join(installed.snapshot.payloadDirectory, 'worker.py'), 'utf8'), code)
  const store = new ExtensionSnapshotStore(target.storeRoot, localKey.pem)
  await assert.rejects(store.verifySnapshot(idOf(installed.snapshot)), { code: 'ACTIVE_NOT_FOUND' })
  const otherVerifier = new ExtensionSnapshotStore(target.storeRoot, foreignKey.pem)
  await assert.rejects(otherVerifier.verifySnapshot(idOf(installed.snapshot)), { code: 'SIGNATURE_INVALID' })
  assert.deepEqual(await readdir(join(target.storeRoot, 'snapshots')), [idOf(installed.snapshot)])
  assert.equal(await store.resolveActive(descriptor.extension_id), undefined)
  assert.equal(installed.selection.enabled, false)
  await store.setEnabled(descriptor.extension_id, true)
  assert.deepEqual(await store.resolveActive(descriptor.extension_id), installed.snapshot)
})

test('valid signatures cannot bypass audit, failed execution or missing human approval', async t => {
  const fixtureData = await fixture(t)
  const { root, target, source, sample } = fixtureData
  const common = { ...target, trial: sample }
  let reviews = 0
  async function refuse(review) {
    reviews++
    assert.equal(review.trial.readback.verified, true)
    return { ...approval, confirmed: false }
  }
  const good = await foreignBundle(fixtureData)
  await assert.rejects(importExternalExtensionBundle({ ...common, ...good }), { code: 'APPROVAL_REQUIRED' })
  await assert.rejects(importExternalExtensionBundle({ ...common, ...good, requestApproval: refuse }), { code: 'APPROVAL_REQUIRED' })
  await assertNotPublished(target)
  for (const [body, phase] of [['import socket\n' + code, 'audit'], ['def run(request):\n    raise RuntimeError()\n', 'sandbox']]) {
    await writeFile(join(source, 'worker.py'), body)
    const bundle = await foreignBundle(fixtureData, join(root, phase))
    await assert.rejects(importExternalExtensionBundle({ ...common, ...bundle, requestApproval: refuse }),
      error => error.code === 'TRIAL_REJECTED' && error.cause.phase === phase)
    await assertNotPublished(target)
  }
  assert.equal(reviews, 1)
})

test('strict bundle layout rejects tampering, unsafe file types and paths before review', async t => {
  const fixtureData = await fixture(t)
  const { target, sample } = fixtureData
  const { bundleDirectory } = await foreignBundle(fixtureData)
  const payload = join(bundleDirectory, 'payload')
  await chmod(payload, 0o700)
  const request = { ...target, bundleDirectory, trial: sample, requestApproval: async () => assert.fail('unexpected review') }
  const signature = join(bundleDirectory, 'signature.json')
  const original = JSON.parse(await readFile(signature, 'utf8'))
  await chmod(signature, 0o600)
  await writeFile(signature, canonical({ ...original, signature: '0'.repeat(128) }))
  await assert.rejects(importExternalExtensionBundle(request), { code: 'SIGNATURE_INVALID' })
  await writeFile(signature, canonical(original))
  const extra = join(bundleDirectory, '.env')
  await writeFile(extra, 'forbidden')
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_BUNDLE' })
  await rm(extra)
  const worker = join(payload, 'worker.py')
  await rm(worker)
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_PAYLOAD' })
  await symlink(join(fixtureData.source, 'worker.py'), worker)
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_PAYLOAD' })
  await rm(worker)
  execFileSync('mkfifo', [worker])
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_PAYLOAD' })
  await rm(worker)
  await writeFile(worker, code)
  await writeFile(join(payload, 'private.pem'), '-----BEGIN PRIVATE KEY-----')
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_PAYLOAD' })
  await rm(join(payload, 'private.pem'))
  const manifest = join(bundleDirectory, 'manifest.json')
  const unsafe = JSON.parse(await readFile(manifest, 'utf8'))
  unsafe.files[0].path = '../outside'
  await chmod(manifest, 0o600)
  await writeFile(manifest, canonical(unsafe))
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_MANIFEST' })
  await assertNotPublished(target)
})

test('an unsigned bundle still requires verified files, a fresh trial and explicit local approval', async t => {
  const fixtureData = await fixture(t)
  const { target, sample, descriptor } = fixtureData
  const { bundleDirectory } = await foreignBundle(fixtureData)
  await rm(join(bundleDirectory, 'public_key.pem'))
  const request = {
    ...target, bundleDirectory, trial: sample,
    async requestApproval(review) {
      const { trial } = review
      assert.equal(review.bundleIdentity.key_fingerprint, null)
      assert.equal(trial.executed, true)
      return approval
    },
  }
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_BUNDLE' })
  await rm(join(bundleDirectory, 'signature.json'))
  const installed = await importExternalExtensionBundle(request)
  assert.equal(installed.snapshot.manifest.descriptor.approval.external_bundle.key_fingerprint, null)
  const store = new ExtensionSnapshotStore(target.storeRoot, installed.publicKey.pem)
  assert.deepEqual(await store.resolveActive(descriptor.extension_id), installed.snapshot)
})

test('a separate authority revoking the staged identity during approval prevents publication', async t => {
  const data = await fixture(t)
  const { bundleDirectory, snapshotId, publicKey } = await foreignBundle(data)
  const path = extensionRevocationPath(join(data.root, 'foreign-store'))
  const key = createPublicKey(publicKey.pem)
  const sourceTrust = { trustDomain: publicKey.trustDomain, revocations: RevocationStore.open(path, key) }
  const authority = createPrivateKey(await readFile(join(data.root, 'foreign-keys/ed25519-private.pem')))
  await assert.rejects(importExternalExtensionBundle({
    ...data.target, bundleDirectory, trial: data.sample, sourceTrust,
    async requestApproval(review) {
      assert.equal(review.bundleIdentity.snapshot_id, snapshotId)
      RevocationStore.open(path, key).revoke({ by: 'snapshotId', value: snapshotId }, authority)
      return approval
    },
  }), { code: 'REVOKED' })
  await assertNotPublished(data.target)
})

test('a self-signed bundle cannot supply a release root or downgrade a release to unsigned', async t => {
  const data = await fixture(t)
  const { bundleDirectory, publicKey } = await foreignBundle(data)
  const log = extensionRevocationPath(join(data.root, 'foreign-store'))
  const revocations = RevocationStore.open(log, createPublicKey(publicKey.pem))
  const request = {
    ...data.target, bundleDirectory, trial: data.sample, requestApproval: async () => assert.fail('unexpected review'),
  }
  await assert.rejects(importExternalExtensionBundle({ ...request, sourceTrust: { trustDomain: publicKey.trustDomain } }),
    { code: 'REVOCATION_INVALID' })
  const sourceTrust = { trustDomain: 'release', revocations }
  await assert.rejects(importExternalExtensionBundle({ ...request, sourceTrust }), { code: 'INVALID_BUNDLE' })
  const manifest = join(bundleDirectory, 'manifest.json')
  const signature = join(bundleDirectory, 'signature.json')
  const forged = JSON.parse(await readFile(manifest, 'utf8'))
  const { snapshot_id: _id, ...descriptor } = forged.descriptor
  descriptor.trustDomain = 'release'
  forged.descriptor = { ...descriptor, snapshot_id: sha(canonical({ descriptor, payload_sha256: forged.payload_sha256 })) }
  const bytes = Buffer.from(canonical(forged))
  const key = createPrivateKey(await readFile(join(data.root, 'foreign-keys', 'ed25519-private.pem')))
  await chmod(manifest, 0o600)
  await chmod(signature, 0o600)
  await writeFile(manifest, bytes)
  await writeFile(signature, canonical({ algorithm: 'Ed25519', key_fingerprint: publicKey.fingerprint,
    manifest_sha256: sha(bytes), signature: sign(null, bytes, key).toString('hex') }))
  await assert.rejects(importExternalExtensionBundle(request), { code: 'INVALID_BUNDLE' })
  await assert.rejects(importExternalExtensionBundle({ ...request, sourceTrust }), { code: 'KEY_INVALID' })
  await rm(signature)
  await rm(join(bundleDirectory, 'public_key.pem'))
  await assert.rejects(importExternalExtensionBundle({ ...request, sourceTrust }), { code: 'INVALID_BUNDLE' })
  await assertNotPublished(data.target)
})
