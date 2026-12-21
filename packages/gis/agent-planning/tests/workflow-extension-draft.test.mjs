import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { canonicalHash, canonicalJson } from '../src/canonical.ts'
import { planCapabilityGap } from '../src/gap-planning.ts'
import { SessionWorkflowDrafts } from '../src/workflow-session-draft.ts'
import { extensionFixture, extensionWorkflow } from './fixtures/workflow-extensions.mjs'

const owner = { id: 'one', session: { id: 'one' } }
const operator = params => extensionWorkflow('gis_extension_run_operator', params)
const missing = capability => planCapabilityGap({ status: 'missing', capability })

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'extension-draft-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return extensionFixture(root)
}

function backfill({ draftId, draftRevisionDigest, handoffId }, { snapshot_id, manifest_sha256 }) {
  return { draftId, draftRevisionDigest, handoffId, snapshotId: snapshot_id, manifestDigest: manifest_sha256 }
}

test('draft identity is independent from workflow identity and canonical content belongs to the Agent', () => {
  const drafts = new SessionWorkflowDrafts()
  const original = operator({ params: { scale: 1, axes: ['x', 'y'] }, capability_tag: 'measure' })
  const first = drafts.save(owner, original)
  const other = { id: 'two', session: { id: 'two' } }
  const otherDraft = drafts.save(other, original)
  assert.match(first.draftRevisionDigest, /^[a-f0-9]{64}$/u)
  assert.notEqual(first.draftId, original.workflowId)
  assert.notEqual(first.draftId, otherDraft.draftId)
  assert.equal(first.draftRevisionDigest, otherDraft.draftRevisionDigest)
  const guidance = missing('measure')
  assert.throws(() => drafts.requestCreation(other, first, 'extension', guidance), { code: 'STALE_WORKFLOW_DRAFT' })
  assert.throws(() => drafts.save({ ...owner }, original, first), { code: 'STALE_WORKFLOW_DRAFT' })

  original.nodes[0].params.params.scale = 2
  const reordered = operator({ capability_tag: 'measure', params: { axes: ['x', 'y'], scale: 1 } })
  assert.deepEqual(drafts.save(owner, reordered, first), first)
  const edited = drafts.save(owner, original, first)
  assert.equal(edited.draftId, first.draftId)
  assert.notEqual(edited.draftRevisionDigest, first.draftRevisionDigest)
  assert.throws(() => drafts.requestCreation(owner, first, 'extension', guidance), { code: 'STALE_WORKFLOW_DRAFT' })
  assert.equal(drafts.requestCreation(owner, edited, 'extension', guidance).draftRevisionDigest, edited.draftRevisionDigest)
})

test('only confirmed absence can attach an authoring handoff to an enabled extension node', () => {
  const drafts = new SessionWorkflowDrafts()
  const draft = drafts.save(owner, operator({ params: { scale: 1 } }))
  const target = { canonicalId: 'measure', source: 'core', packId: null, requiredTools: [], requiredAssets: [],
    requiresSeparateAuthorization: false }
  for (const gap of [
    { status: 'forbidden', reason: 'policy' }, { status: 'unknown', reason: 'index-incomplete' },
    { status: 'available', mode: 'active', target },
    { status: 'available', mode: 'activation', target: { ...target, source: 'lib', packId: 'standard' } },
  ]) {
    const guidance = planCapabilityGap({ capability: 'measure', ...gap })
    assert.throws(() => drafts.requestCreation(owner, draft, 'extension', guidance), { code: 'CREATION_MODE_NOT_ELIGIBLE' })
  }
  assert.throws(() => drafts.requestCreation(owner, draft, 'missing-node', missing('measure')), { code: 'INVALID_CREATION_TARGET' })
  const handoff = drafts.requestCreation(owner, draft, 'extension', missing('measure'))
  assert.deepEqual(handoff, { ...draft, handoffId: handoff.handoffId, nodeId: 'extension', capability: 'measure' })
})

test('backfill freezes the exact signed capability and retains the unchanged authored arguments', t => {
  const fixture = setup(t)
  const selected = fixture.install({ kind: 'codec' })
  fixture.activate(selected)
  const drafts = new SessionWorkflowDrafts()
  const params = { input_path: 'weather.nc', variable: 'rain', level: 'none', time_slice: 'none',
    crs: 'EPSG:4326', target_grid: 'native', params: { scale: 1 } }
  const initial = extensionWorkflow('gis_format_decode', params)
  const draft = drafts.save(owner, initial)
  const wrong = drafts.requestCreation(owner, draft, 'extension', missing('another-capability'))
  assert.throws(() => drafts.prepareBackfill(owner, backfill(wrong, selected.binding), fixture.extensions),
    { code: 'EXTENSION_MANIFEST_MISMATCH' })
  const handoff = drafts.requestCreation(owner, draft, 'extension', missing('netcdf'))
  const request = backfill(handoff, selected.binding)
  assert.throws(() => drafts.prepareBackfill(owner, { ...request, manifestDigest: '0'.repeat(64) }, fixture.extensions),
    { code: 'EXTENSION_MANIFEST_MISMATCH' })
  const ready = drafts.prepareBackfill(owner, request, fixture.extensions)
  assert.deepEqual(ready.workflow.nodes[0].extensionBinding, selected.binding)
  assert.deepEqual(ready.workflow.nodes[0].params, { ...params, codec_extension_id: selected.binding.extension_id,
    snapshot_id: selected.binding.snapshot_id, expected_manifest_sha256: selected.binding.manifest_sha256 })
  assert.deepEqual(initial.nodes[0].params, params)
  assert.equal(initial.nodes[0].extensionBinding, undefined)
})

test('an active descriptor requires approval even when its manifest bytes carry a valid signature', t => {
  const fixture = setup(t)
  const candidate = fixture.install()
  const manifest = JSON.parse(readFileSync(join(candidate.path, 'manifest.json'), 'utf8'))
  const { approval: _approval, snapshot_id: _snapshotId, ...descriptor } = manifest.descriptor
  const snapshot_id = canonicalHash({ descriptor, payload_sha256: manifest.payload_sha256 })
  const bytes = Buffer.from(canonicalJson({ ...manifest, descriptor: { ...descriptor, snapshot_id } }))
  const sha = value => createHash('sha256').update(value).digest('hex')
  const manifest_sha256 = sha(bytes)
  const path = join(fixture.extensions.storeRoot, 'snapshots', snapshot_id)
  renameSync(candidate.path, path)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const revocationPublicKeyPath = join(dirname(fixture.extensions.publicKeyPath), 'revocation.pem')
  copyFileSync(fixture.extensions.publicKeyPath, revocationPublicKeyPath)
  writeFileSync(fixture.extensions.publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }))
  writeFileSync(join(path, 'manifest.json'), bytes)
  writeFileSync(join(path, 'signature.json'), canonicalJson({
    algorithm: 'Ed25519', key_fingerprint: sha(spki), manifest_sha256,
    signature: sign(null, bytes, privateKey).toString('hex'),
  }))
  const binding = { ...candidate.binding, snapshot_id, manifest_sha256 }
  fixture.activate({ binding })

  const drafts = new SessionWorkflowDrafts()
  const draft = drafts.save(owner, operator({ params: { scale: 1 } }))
  const handoff = drafts.requestCreation(owner, draft, 'extension', missing('measure'))
  assert.throws(() => drafts.prepareBackfill(owner, backfill(handoff, binding), { ...fixture.extensions, revocationPublicKeyPath }),
    { code: 'EXTENSION_SNAPSHOT_INVALID' })
})
