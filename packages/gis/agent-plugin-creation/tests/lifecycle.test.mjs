import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { revocationFormat, RevocationReader } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { auditPlugin, scaffoldPlugin, signPlugin, trialPlugin, verifyPlugin, workflowContract } from '../src/lifecycle.ts'
import { RevocationStore, checkSnapshotAccess } from '../src/revocation.ts'
import { extensionVerificationKey } from '../src/extension-manifest.ts'
import GisAgentPluginCreation from '../src/index.ts'

const request = { canonicalId: 'gis-candidate-layer-qc', reviewDigest: '1'.repeat(64) }
const { files } = scaffoldPlugin(request)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const edit = (tree, file, content) => ({ ...tree, [file]: content })
const execute = (release, key, store) =>
  verifyPlugin(release, key, store, { mode: 'execution', activeSnapshotId: release.payload?.snapshotId })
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

test('proposals enforce the same candidate namespace as the scaffold', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const agent = { id: 'proposal' }
  ctx.provide('agents', { get: () => agent })
  ctx.provide('tools', {})
  await ctx.plugin(GisAgentPluginCreation)
  const candidate = {
    tool: { name: 'example.measure', inputSchemaJson: '{}', outputSchemaJson: '{}' },
    data: { coordinates: 'not-applicable', unit: 'unitless', noData: 'not-applicable' },
    resources: { maxInputBytes: 1024, maxOutputBytes: 1024, timeoutMs: 1000 }, qc: ['source-integrity'],
  }
  const propose = canonicalId => ctx.gisAgentPluginCreation.propose(agent, undefined, {
    schemaVersion: 1, requestId: 'request', capability: 'example', goal: 'Measure the data', candidate: { ...candidate, canonicalId },
  }, { schemaVersion: 1, sessionId: agent.id, capability: 'example', coverage: 'reviewed', evidence: [], observations: [] },
  AbortSignal.timeout(1000))
  assert.throws(() => propose('gis-ordinary-name'), { code: 'INVALID_BRIEF' })
  assert.deepEqual(propose(request.canonicalId).blockers, ['NATIVE_STEP_REQUIRED'])
})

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
  const check = (r, anchor = key.publicKey) => execute(r, anchor, store)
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

for (const by of ['pluginDigest', 'keyFingerprint', 'releaseId', 'trustDomain', 'snapshotId']) {
  test('revocation persists and blocks signing and activation by ' + by, t => {
    const { release, store, key, admin, path, pin, sign } = setup(t)
    const stale = new RevocationStore(path, admin.publicKey, pin)
    const target = { by, value: release.payload[by] }
    assert.throws(() => store.revoke(target, key.privateKey), { code: 'REVOCATION_INVALID' })
    const { checkpoint, receipt } = store.revoke(target, admin.privateKey)
    assert.equal(receipt.readback.checkpoint.logSha256, sha(readFileSync(path)))
    assert.throws(() => execute(release, key.publicKey, stale), { code: 'REVOCATION_INVALID' })
    const reopened = new RevocationStore(path, admin.publicKey, checkpoint)
    for (const reader of [store, reopened])
      assert.throws(() => execute(release, key.publicKey, reader), { code: 'REVOKED' })
    assert.throws(() => sign(), { code: 'REVOKED' })
    if (by === 'releaseId') assert(execute(sign(files, undefined, 'r2').release, key.publicKey, store))
  })
}

test('business readers have no writer operations and reject stale or missing revocation state', t => {
  const { path, store, admin, release } = setup(t)
  const open = () => RevocationReader.open(path, admin.publicKey)
  const reader = open()
  assert.equal('initialize' in RevocationReader, false)
  assert.equal('revoke' in reader, false)
  assert.equal(reader.isRevoked(release.payload), false)
  store.revoke({ by: 'snapshotId', value: release.payload.snapshotId }, admin.privateKey)
  assert.throws(() => reader.isRevoked(release.payload), { code: 'REVOCATION_INVALID' })
  assert.equal(open().isRevoked(release.payload), true)
  unlinkSync(path + '.floor')
  assert.throws(open, { code: 'REVOCATION_IO' })
})

test('explicit refresh advances a shared writer only after verifying the Host journal', t => {
  const { path, store, admin, key, pin, release } = setup(t)
  const pending = RevocationStore.open(path, admin.publicKey)
  const fixed = RevocationReader.open(path, admin.publicKey)
  const journal = revocationFormat.hostFloor(path)
  const initial = readFileSync(journal)
  const { checkpoint } = store.revoke({ by: 'releaseId', value: release.payload.releaseId }, admin.privateKey)
  const current = readFileSync(journal)
  writeFileSync(journal, initial)
  assert.throws(() => pending.refreshCheckpoint(), { code: 'REVOCATION_INVALID' })
  assert.equal(pending.checkpoint.sequence, pin.sequence)

  writeFileSync(journal, current)
  assert.deepEqual(pending.refreshCheckpoint(), checkpoint)
  assert.throws(() => execute(release, key.publicKey, pending), { code: 'REVOKED' })
  assert.throws(() => fixed.isRevoked(release.payload), { code: 'REVOCATION_INVALID' })
  assert.equal(fixed.refresh().isRevoked(release.payload), true)
  assert.equal(fixed.checkpoint.sequence, pin.sequence)
  assert.equal(pending.revoke({ by: 'releaseId', value: 'other' }, admin.privateKey).checkpoint.sequence, 2)
})

test('reopening rejects a simultaneous rollback of the log, checkpoint and sibling floor', t => {
  const { path, store, admin, pin } = setup(t)
  const journal = revocationFormat.hostFloor(path)
  const initial = readFileSync(journal)
  const backups = ['', '.checkpoint', '.floor'].map(suffix => [path + suffix, readFileSync(path + suffix)])
  const { checkpoint } = store.revoke({ by: 'releaseId', value: 'release-1' }, admin.privateKey)
  assert.deepEqual(RevocationReader.open(path, admin.publicKey, pin).checkpoint, checkpoint)
  assert.throws(() => RevocationReader.open(path, admin.publicKey, { ...pin, logSha256: sha('fork') }),
    { code: 'REVOCATION_INVALID' })
  for (const [name, bytes] of backups) writeFileSync(name, bytes)
  for (const reader of [RevocationReader, RevocationStore]) {
    assert.throws(() => reader.open(path, admin.publicKey), { code: 'REVOCATION_INVALID' })
    assert.throws(() => reader.open(path, admin.publicKey, checkpoint), { code: 'REVOCATION_INVALID' })
  }
  writeFileSync(journal, initial)
  assert.throws(() => RevocationReader.open(path, admin.publicKey, checkpoint), { code: 'REVOCATION_INVALID' })
  assert.throws(() => store.refreshCheckpoint(), { code: 'REVOCATION_INVALID' })
  assert.deepEqual(store.checkpoint, checkpoint)
})

test('corrupt, rolled back, missing and symlinked revocation logs fail closed', t => {
  const { dir, path, store, admin, key, release } = setup(t)
  const empty = readFileSync(path)
  const check = () => execute(release, key.publicKey, store)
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

test('plugin execution needs a live selection and inspection never returns worker files', t => {
  const { release, store, key, admin, audit } = setup(t)
  const pending = RevocationStore.open(store.path, admin.publicKey)
  const inspect = access => verifyPlugin(release, key.publicKey, store, access)
  const { snapshotId, trustDomain } = release.payload
  assert.equal(trustDomain, 'local-authoring')
  assert.throws(() => inspect(), { code: 'ACTIVE_NOT_FOUND' })
  assert.throws(() => inspect({ mode: 'execution', activeSnapshotId: sha('old') }), { code: 'ACTIVE_NOT_FOUND' })
  assert.throws(() => signPlugin(files, audit, 'r2', key.privateKey, store, 'release'), { code: 'KEY_INVALID' })
  const auditOnly = { mode: 'historical-audit' }
  const evidence = inspect(auditOnly)
  const resume = { mode: 'approval-resume', expectedManifestSha256: evidence.manifestSha256 }
  assert.throws(() => inspect({ ...resume, mode: 'unknown' }), { code: 'APPROVAL_REQUIRED' })
  for (const result of [evidence, inspect(resume)]) {
    assert(Object.isFrozen(result))
    assert.equal(result.executable, false)
    assert(!('files' in result))
  }
  assert.throws(() => inspect({ ...resume, expectedManifestSha256: snapshotId }), { code: 'APPROVAL_REQUIRED' })
  store.revoke({ by: 'snapshotId', trustDomain: 'dev-test', value: snapshotId }, admin.privateKey)
  assert(execute(release, key.publicKey, store))
  store.revoke({ by: 'snapshotId', trustDomain, value: snapshotId }, admin.privateKey)
  assert.throws(() => inspect(resume), { code: 'REVOKED' })
  assert.throws(() => verifyPlugin(release, key.publicKey, pending, resume), { code: 'REVOKED' })
  assert.equal(inspect(auditOnly).revoked, true)
})

test('the durable checkpoint rejects downgraded pins, stale log and pin pairs, forks and missing pins', t => {
  const { store, path, pin, admin, dir } = setup(t)
  const empty = readFileSync(path)
  const originalPin = readFileSync(path + '.checkpoint')
  const open = checkpoint => new RevocationStore(path, admin.publicKey, checkpoint)
  const { checkpoint } = store.revoke({ by: 'trustDomain', value: 'release' }, admin.privateKey)
  assert.equal(checkpoint.sequence, 1)
  assert(Object.isFrozen(checkpoint))
  for (const bad of [pin, checkpoint.logSha256, null, { ...checkpoint, sequence: 0 }, { ...checkpoint, sequence: 2 },
    { ...checkpoint, schema: 'gis.plugin.checkpoint.v1' }, { ...checkpoint, extra: true }])
    assert.throws(() => open(bad), { code: 'REVOCATION_INVALID' })
  const current = readFileSync(path)
  writeFileSync(path, empty)
  assert.throws(() => open(pin), { code: 'REVOCATION_INVALID' })
  const latestPin = readFileSync(path + '.checkpoint')
  writeFileSync(path + '.checkpoint', originalPin)
  assert.throws(() => RevocationStore.open(path, admin.publicKey), { code: 'REVOCATION_INVALID' })
  writeFileSync(path + '.checkpoint', latestPin)
  const fork = join(dir, 'fork')
  const forkPin = RevocationStore.initialize(fork, admin.publicKey)
  writeFileSync(path, readFileSync(fork))
  assert.throws(() => open(forkPin), { code: 'REVOCATION_INVALID' })
  writeFileSync(path, current)
  assert(open(checkpoint))
  unlinkSync(path + '.checkpoint')
  assert.throws(() => open(checkpoint), { code: 'REVOCATION_IO' })
})

test('checkpoint contents cannot legitimize invalid record signatures or downgraded schemas', t => {
  const { store, admin, path, pin: initialPin } = setup(t)
  const pending = RevocationReader.open(path, admin.publicKey)
  const { checkpoint } = store.revoke({ by: 'releaseId', value: 'current' }, admin.privateKey)
  const log = readFileSync(path, 'utf8')
  for (const changed of [log.replace('current', 'invalid'), log.replace('revocations.v2', 'revocations.v1'),
    log.replace('revocation.v2', 'revocation.v1'), log.replace('"sequence":1', '"sequence":0')]) {
    const pin = { ...checkpoint, logSha256: sha(changed) }
    writeFileSync(path, changed)
    writeFileSync(path + '.checkpoint', JSON.stringify(pin, Object.keys(pin).sort()))
    assert.throws(() => new RevocationStore(path, admin.publicKey, pin), { code: 'REVOCATION_INVALID' })
    assert.throws(() => pending.refreshCheckpoint(), { code: 'REVOCATION_INVALID' })
    assert.deepEqual(pending.checkpoint, initialPin)
  }
})

test('each fixed SPKI belongs to one domain and the public test signer never authorizes release', t => {
  const { store, audit, release } = setup(t)
  const seed = createHash('sha256').update('gis-release-manifest.v2 public dev-test fixture').digest()
  const testKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' })
  const publisher = createPublicKey({ type: 'spki', format: 'der',
    key: Buffer.from('MCowBQYDK2VwAyEAvcbKoO1/Pm+dRUOUyj7unF1hOwIJS5y84mI42/Z5Tbk=', 'base64') })
  const fixture = createPublicKey(testKey)
  for (const [key, domain] of [[publisher, 'release'], [fixture, 'dev-test']]) {
    const pem = key.export({ type: 'spki', format: 'pem' })
    for (const expected of ['release', 'dev-test', 'local-authoring']) {
      if (domain === expected) assert(extensionVerificationKey(pem, expected).equals(key))
      else assert.throws(() => extensionVerificationKey(pem, expected), { code: 'KEY_INVALID' })
    }
  }
  const issued = signPlugin(files, audit, 'sample', testKey, store, 'dev-test').release
  const active = { mode: 'execution', activeSnapshotId: issued.payload.snapshotId }
  assert.deepEqual(verifyPlugin(issued, fixture, store, active, 'dev-test').files, files)
  assert.throws(() => verifyPlugin(issued, fixture, store, active, 'release'), { code: 'KEY_INVALID' })
  assert.throws(() => signPlugin(files, audit, 'sample', testKey, store, 'release'), { code: 'KEY_INVALID' })
  const forged = { ...release.payload, trustDomain: 'release', manifestSha256: sha('signed') }
  assert.throws(() => checkSnapshotAccess(forged, { ...active, activeSnapshotId: forged.snapshotId }, store),
    { code: 'KEY_INVALID' })
})
