import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { auditPlugin, scaffoldPlugin, signPlugin, trialPlugin, verifyPlugin, workflowContract } from '../src/lifecycle.ts'
import { RevocationStore } from '../src/revocation.ts'

const request = { canonicalId: 'gis-candidate-layer-qc', reviewDigest: '1'.repeat(64) }
const { files } = scaffoldPlugin(request)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const edit = (tree, file, content) => ({ ...tree, [file]: content })
const keyPair = () => generateKeyPairSync('ed25519')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'revocations')
  const key = keyPair()
  const admin = keyPair()
  const pin = RevocationStore.initialize(path, admin.publicKey)
  const store = new RevocationStore(path, admin.publicKey, pin)
  const audit = auditPlugin(files)
  const sign = (tree = files, report = audit, id = 'release-1', signer = key.privateKey) =>
    signPlugin(tree, report, id, signer, store)
  const signed = sign()
  return { dir, path, pin, store, admin, key, audit, sign, ...signed }
}

test('scaffolding reserves a private namespace, fixed file set and explicit sandbox policy', () => {
  for (const canonicalId of ['gis-agent-planning', 'gis-candidate-../core', 'gis-candidate-X', 'gis-candidate-a--b',
    'gis-candidate-a/b', 'gis-candidate-a\\b', 'gis-candidate-a\n', 'gis-candidate-' + 'a'.repeat(96)])
    assert.throws(() => scaffoldPlugin({ ...request, canonicalId }), { code: 'INVALID_SCAFFOLD' })
  for (const fields of [{ reviewDigest: 'bad' }, { writes: ['/tmp'] }, { name: '@deepseek-ai/dsh-gis-agent' }])
    assert.throws(() => scaffoldPlugin({ ...request, ...fields }), { code: 'INVALID_SCAFFOLD' })
  const manifest = JSON.parse(files['manifest.json'])
  assert.equal(workflowContract.authScope, 'session_tool')
  assert.deepEqual(manifest.sandbox.engines, ['L1_BWRAP', 'L1_OCI'])
  assert.equal(manifest.sandbox.network, false)
  assert.equal(manifest.resourceBudget.cpuThreads, 1)
  assert.equal(manifest.resourceBudget.allowGpu, false)
  assert.equal(manifest.workflowContract.sideEffects, 'workspace_write')
  assert.equal(manifest.provenance.receipt, 'gis.receipt.v2')
  for (const tree of [{ ...files, '../extra': '' }, { ...files, 'worker.py': { symlink: 'x' } },
    { ...files, 'worker.py': 'x'.repeat(65537) }, { ...files, 'worker.py': '\ud800' }, {}, null])
    assert.throws(() => auditPlugin(tree), { code: 'INVALID_TREE' })
})

test('trial and audit are deterministic and never execute the candidate', () => {
  const trial = trialPlugin(files)
  assert.equal(trial.accepted, true)
  assert.equal(trial.executed, false)
  const audit = auditPlugin(files)
  assert.equal(audit.passed, true)
  assert.deepEqual(audit, auditPlugin(Object.fromEntries(Object.entries(files).reverse())))
  assert.equal(audit.pluginDigest, trial.pluginDigest)
  const index = Object.keys(files).sort().map(path => ({
    path, sha256: sha(files[path]), sizeBytes: Buffer.byteLength(files[path]),
  }))
  assert.equal(audit.pluginDigest, sha(JSON.stringify(index)))
  assert.equal(audit.receipt.receiptVersion, 'gis.receipt.v2')
  assert.match(audit.receipt.verifiedFacts[0].readbackHash, /^[a-f0-9]{64}$/)
  for (const [pattern, code] of [
    ['os.system("forbidden")', 'HOST_EXECUTION'], ['import pickle', 'DESERIALIZATION'],
    ['joblib.load(path)', 'DESERIALIZATION'], ['import socket', 'NETWORK'], ['api_key = "fixture"', 'SECRET'],
    ['device = 0', 'DEVICE'], ['torch.device("cuda:0")', 'DEVICE'], ['open("other", "w")', 'UNDECLARED_WRITE'],
    ['raise AssertionError()', 'UNREVIEWED_SOURCE'],
  ]) {
    const tree = edit(files, 'worker.py', files['worker.py'] + pattern)
    const report = auditPlugin(tree)
    assert.equal(report.passed, false)
    assert.equal(report.receipt.verifiedFacts[0].value, false)
    assert(report.findings.includes(code), code)
    assert.notEqual(report.auditDigest, audit.auditDigest)
    assert.equal(trialPlugin(tree).executed, false)
  }
  for (const field of ['workflowContract', 'sandbox', 'provenance', 'resourceBudget', 'reviewDigest']) {
    const meta = JSON.parse(files['manifest.json'])
    delete meta[field]
    assert.equal(auditPlugin(edit(files, 'manifest.json', JSON.stringify(meta))).passed, false)
  }
  for (const patch of [{ writes: ['other'] }, { scripts: { install: 'unexpected' } }, { name: '@deepseek-ai/cordis' }]) {
    for (const file of ['manifest.json', 'package.json']) {
      const report = auditPlugin(edit(files, file, JSON.stringify({ ...JSON.parse(files[file]), ...patch })))
      assert.equal(report.passed, false)
    }
  }
})

test('Ed25519 release pins all bytes, exact passing report, key and release ID', t => {
  const { release, store, key, sign, audit } = setup(t)
  assert.deepEqual(release, sign().release)
  const check = (r, anchor = key.publicKey) => verifyPlugin(r, anchor, store)
  const verified = check(JSON.parse(JSON.stringify(release)))
  assert.deepEqual(verified.files, files)
  assert(Object.isFrozen(verified.files))
  assert.equal(verified.receipt.readback.auditDigest, audit.auditDigest)
  assert.deepEqual(verified.receipt, check(release).receipt)
  assert.notEqual(verified.receipt.verifiedFacts[0].readbackHash,
    check(sign(files, audit, 'r2').release).receipt.verifiedFacts[0].readbackHash)
  assert.equal(release.payload.keyFingerprint, sha(key.publicKey.export({ type: 'spki', format: 'der' })))
  assert.throws(() => check(release, keyPair().publicKey), { code: 'SIGNATURE_INVALID' })
  assert.throws(() => check(release, key.privateKey), { code: 'KEY_INVALID' })
  assert.throws(() => sign(files, audit, 'r', generateKeyPairSync('ed448').privateKey), { code: 'KEY_INVALID' })
  assert.throws(() => sign(files, audit, '../r'), { code: 'RELEASE_INVALID' })
  const changed = edit(files, 'worker.py', files['worker.py'] + '#')
  const failed = auditPlugin(changed)
  assert.throws(() => sign(changed, failed), { code: 'AUDIT_REQUIRED' })
  assert.throws(() => sign(changed, { ...failed, passed: true }), { code: 'AUDIT_REQUIRED' })
  assert.throws(() => sign(scaffoldPlugin({ ...request, reviewDigest: '2'.repeat(64) }).files), { code: 'AUDIT_REQUIRED' })
  for (const modify of [
    r => delete r.signature, r => delete r.audit, r => { r.signature += '00' }, r => { r.audit.passed = false },
    r => { r.payload.releaseId = 'other' }, r => { r.payload.pluginDigest = '0'.repeat(64) },
    r => { r.payload.auditDigest = '0'.repeat(64) }, r => { r.extra = 1 }, r => delete r.files['package.json'],
    ...Object.keys(files).map(path => r => { r.files[path] += ' ' }),
  ]) {
    const copy = structuredClone(release)
    modify(copy)
    assert.throws(() => check(copy))
  }
})

for (const by of ['pluginDigest', 'keyFingerprint', 'releaseId']) {
  test('revocation persists and blocks signing and activation by ' + by, t => {
    const { release, store, key, admin, path, pin, sign } = setup(t)
    const stale = new RevocationStore(path, admin.publicKey, pin)
    const target = { by, value: release.payload[by] }
    assert.throws(() => store.revoke(target, key.privateKey), { code: 'REVOCATION_INVALID' })
    const { checkpoint, receipt } = store.revoke(target, admin.privateKey)
    assert.equal(receipt.readback.checkpoint, sha(readFileSync(path)))
    assert.throws(() => verifyPlugin(release, key.publicKey, stale), { code: 'REVOCATION_INVALID' })
    const reopened = new RevocationStore(path, admin.publicKey, checkpoint)
    for (const reader of [store, reopened])
      assert.throws(() => verifyPlugin(release, key.publicKey, reader), { code: 'REVOKED' })
    assert.throws(() => sign(), { code: 'REVOKED' })
    if (by === 'releaseId') assert(verifyPlugin(sign(files, undefined, 'r2').release, key.publicKey, store))
  })
}

test('corrupt, rolled back, missing and symlinked revocation logs fail closed', t => {
  const { dir, path, store, admin, key, release } = setup(t)
  const empty = readFileSync(path)
  const check = () => verifyPlugin(release, key.publicKey, store)
  assert.throws(() => RevocationStore.initialize(path, admin.publicKey))
  assert.throws(() => store.revoke({ by: 'unknown', value: 'r' }, admin.privateKey))
  store.revoke({ by: 'releaseId', value: 'other' }, admin.privateKey)
  store.revoke({ by: 'releaseId', value: 'third' }, admin.privateKey)
  assert(check())
  const good = readFileSync(path)
  const bad = good.toString().replace('other', 'wrong')
  writeFileSync(path, bad)
  assert.throws(check)
  assert.throws(() => new RevocationStore(path, admin.publicKey, sha(bad)), { code: 'REVOCATION_INVALID' })
  writeFileSync(path, empty)
  assert.throws(check)
  unlinkSync(path)
  assert.throws(check)
  writeFileSync(join(dir, 'copy'), good, { mode: 0o600 })
  symlinkSync('copy', path)
  assert.throws(check)
})
