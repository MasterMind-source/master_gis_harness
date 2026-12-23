import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  confirmAndMountExtension, runExtensionTrial, verifyTrialReceipt, verifyExtensionSnapshot,
  ExtensionSnapshotStore, RevocationStore, extensionRevocationPath, initializeExtensionSigningKey, inspectExtensionPayload,
} from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import { apply, prepareCustomTrial } from '../src/index.ts'

const library = join(import.meta.dirname, '../../../../lib/qgis')
const sha = data => createHash('sha256').update(data).digest('hex')
const python = '/usr/bin/python3'
const executable = '/usr/bin/qgis_process'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'processing-'))
  const keys = join(root, 'keys')
  const extensionStoreRoot = join(root, 'store')
  const extensionPublicKeyPath = join(root, 'public.pem')
  const extensionRevocationPublicKeyPath = join(root, 'revocation.pem')
  const workspaceRoot = join(root, 'workspace')
  const { pem, trustDomain } = await initializeExtensionSigningKey(keys, extensionStoreRoot)
  await writeFile(extensionPublicKeyPath, pem)
  const authority = generateKeyPairSync('ed25519')
  await writeFile(extensionRevocationPublicKeyPath, authority.publicKey.export({ type: 'spki', format: 'pem' }))
  const revocationPath = extensionRevocationPath(extensionStoreRoot)
  RevocationStore.initialize(revocationPath, authority.publicKey)
  const revocations = RevocationStore.open(revocationPath, authority.publicKey)
  const store = new ExtensionSnapshotStore(extensionStoreRoot, pem, { trustDomain, revocations })
  await mkdir(workspaceRoot)
  const old = { GIS_SANDBOX_MODE: process.env.GIS_SANDBOX_MODE, GIS_RESOURCE_BROKER_DB: process.env.GIS_RESOURCE_BROKER_DB }
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  const snapshots = []
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    for (const snapshot of snapshots) {
      await chmod(snapshot.snapshotDirectory, 0o700)
      await chmod(snapshot.payloadDirectory, 0o700)
    }
    await rm(root, { recursive: true })
  })
  let tool
  apply({
    effect(register) { t.after(register()) },
    tools: { register(value) { tool = value; return () => {} } },
    sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) },
    get: () => undefined,
  }, { workspaceRoot, python, executable, executableSha256: sha(await readFile(executable)), backendVersion: '3.44.12-Solothurn',
    extensionStoreRoot, extensionPublicKeyPath, extensionTrustDomain: trustDomain, extensionRevocationPublicKeyPath })
  const session = { id: 'processing', header: { cwd: workspaceRoot } }
  const invoke = args => tool.execute(args, { agent: { id: session.id, session }, callId: 'processing', signal: t.signal })

  async function publish(kind, mutate = text => text) {
    const source = join(root, 'source-' + snapshots.length)
    const example = join(library, 'parcel-' + kind)
    const descriptor = JSON.parse(await readFile(join(example, 'descriptor.json'), 'utf8'))
    const { extension_id, contract } = descriptor
    await cp(join(example, 'payload'), source, { recursive: true })
    const path = join(source, contract.artifact)
    const text = mutate(await readFile(path, 'utf8'))
    await writeFile(path, text)
    const { payload_sha256 } = await inspectExtensionPayload(source)
    const approval = { approved_by: 'fixture', approved_at: descriptor.created_at, review_digest: sha(text), payload_sha256 }
    const snapshot = await store.publishSnapshot({ ...descriptor, approval }, source, keys)
    assert.equal(snapshot.manifest.descriptor.trustDomain, trustDomain)
    snapshots.push(snapshot)
    const { snapshot_id } = snapshot.manifest.descriptor
    await store.activate(extension_id, snapshot_id)
    const args = { extension_id, snapshot_id, algorithmId: contract.kind, input: 'input.gpkg', layer: 'polygons',
      output: kind + '.gpkg', ...(kind === 'script' ? { parameters: { DISTANCE: 10 } } : {}) }
    return { ...snapshot, args, path: join(snapshot.payloadDirectory, contract.artifact), digest: sha(text) }
  }
  const revoke = snapshotId => revocations.revoke({ by: 'snapshotId', value: snapshotId, trustDomain }, authority.privateKey)
  return { root, workspaceRoot, store, publish, invoke, revoke }
}

function createInput(path) {
  execFileSync(python, ['-I', '-B', '-c', `
import runpy, sys
from osgeo import osr
osr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(3857)
runpy.run_path(sys.argv[1])['create_vector'](sys.argv[2], srs)
`, join(import.meta.dirname, 'worker-smoke.py'), path])
}

for (const kind of ['script', 'model']) {
  test('offline signed Processing ' + kind + ' publishes an independently verified GeoPackage', async t => {
    const { workspaceRoot, publish, invoke } = await fixture(t)
    const { args, digest, snapshotDirectory } = await publish(kind)
    createInput(join(workspaceRoot, args.input))
    const result = await invoke(args)
    assert.equal(result.extension_id, args.extension_id)
    assert.equal(result.snapshot_id, args.snapshot_id)
    assert.equal(result.artifact_kind, args.algorithmId)
    assert.equal(result.artifact_sha256, digest)
    assert.equal(result.manifest_sha256, sha(await readFile(join(snapshotDirectory, 'manifest.json'))))
    assert.equal(result.qc.status, 'PASS')
    assert.ok(result.qc.checks.includes('file_readback'))
    assert.equal(result.output.featureCount, 2)
    assert.match(result.output.crs, /3857/)
    assert.equal(result.output.geometryType, kind === 'script' ? 'Polygon' : 'Point')
    const output = join(workspaceRoot, args.output)
    assert.equal(result.output.sha256, sha(await readFile(output)))
    execFileSync(python, ['-I', '-B', '-c', `
import sys
from osgeo import gdal
gdal.UseExceptions()
with gdal.OpenEx(sys.argv[1], gdal.OF_VECTOR, allowed_drivers=['GPKG']) as data:
    shapes = [f.GetGeometryRef().Clone() for f in data.GetLayer(0)]
    if sys.argv[2] == 'model':
        assert sorted((p.GetX(), p.GetY()) for p in shapes) == [(35, 35), (90, 90)]
    else:
        assert all(p.IsValid() for p in shapes)
        assert sorted(round(p.GetEnvelope()[0], 2) for p in shapes) == [-2.82, 57.74]
`, output, kind])
  })
}

test('inactive, unsigned, swapped, changed and linked snapshots fail before sandbox admission', async t => {
  const { workspaceRoot, store, publish, invoke } = await fixture(t)
  const { args, path, snapshotDirectory, payloadDirectory } = await publish('script')
  const denied = (code, change = {}) => assert.rejects(invoke({ ...args, ...change }), { code })
  const updated = await publish('script', text => text.replace('radius / 10', 'radius / 20'))
  await denied('EXTENSION_NOT_ACTIVE')
  await store.rollback(args.extension_id)
  await assert.rejects(invoke(updated.args), { code: 'EXTENSION_NOT_ACTIVE' })
  process.env.GIS_SANDBOX_MODE = 'L1_BWRAP'
  await denied('BACKEND_UNAVAILABLE')
  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  await denied('INVALID_PARAMETERS', { parameters: { DISTANCE: 3, OUTPUT: '/tmp/other.gpkg' } })
  await denied('PATH_DENIED', { output: '../other.gpkg' })
  await denied('EXTENSION_NOT_ACTIVE', { snapshot_id: '0'.repeat(64) })
  await store.setEnabled(args.extension_id, false)
  await denied('EXTENSION_NOT_ACTIVE')
  await store.setEnabled(args.extension_id, true)
  await chmod(snapshotDirectory, 0o700)
  const signature = join(snapshotDirectory, 'signature.json')
  const signed = await readFile(signature)
  await unlink(signature)
  await denied('EXTENSION_SNAPSHOT_INVALID')
  const forged = signed.toString().replace(/"signature":"[0-9a-f]+"/, '"signature":"' + '0'.repeat(128) + '"')
  await writeFile(signature, forged)
  await denied('EXTENSION_SNAPSHOT_INVALID')
  await writeFile(signature, signed)
  await chmod(path, 0o600)
  await writeFile(path, 'changed')
  await denied('EXTENSION_SNAPSHOT_INVALID')
  await chmod(payloadDirectory, 0o700)
  await unlink(path)
  await symlink(join(library, 'parcel-script/payload/zones.py'), path)
  await denied('EXTENSION_SNAPSHOT_INVALID')
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('a live revocation blocks a signed snapshot while its selection is still active', async t => {
  const { workspaceRoot, store, publish, revoke, invoke } = await fixture(t)
  const { args, snapshotDirectory } = await publish('script')
  assert.equal(revoke(args.snapshot_id).checkpoint.sequence, 1)
  const selected = (await store.readActive()).extensions[args.extension_id]
  assert.equal(selected.snapshot_id, args.snapshot_id)
  assert.equal(selected.enabled, true)
  const evidence = await store.inspectSnapshot(args.snapshot_id, { mode: 'historical-audit' })
  assert.equal(evidence.revoked, true)
  assert.equal(evidence.executable, false)
  const expectedManifestSha256 = sha(await readFile(join(snapshotDirectory, 'manifest.json')))
  await assert.rejects(store.inspectSnapshot(args.snapshot_id, { mode: 'approval-resume', expectedManifestSha256 }),
    { code: 'REVOKED' })
  await assert.rejects(invoke(args), { code: 'EXTENSION_REVOKED' })
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('revocation takes precedence for a deactivated Processing snapshot', async t => {
  const { workspaceRoot, store, publish, revoke, invoke } = await fixture(t)
  const { args } = await publish('model')
  await store.setEnabled(args.extension_id, false)
  await assert.rejects(invoke(args), { code: 'EXTENSION_NOT_ACTIVE' })
  const historical = { mode: 'historical-audit' }
  const disabled = await store.inspectSnapshot(args.snapshot_id, historical)
  assert.equal(disabled.revoked, false)

  revoke(args.snapshot_id)
  await assert.rejects(store.setEnabled(args.extension_id, true), { code: 'REVOKED' })
  await assert.rejects(invoke(args), { code: 'EXTENSION_REVOKED' })
  const { checkpoint, ...revoked } = await store.inspectSnapshot(args.snapshot_id, historical)
  const { checkpoint: previous, ...metadata } = disabled
  assert.equal(checkpoint.sequence, previous.sequence + 1)
  assert.deepEqual(revoked, { ...metadata, revoked: true })
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('signed unsafe Python and unsafe model children or XML fail without opening the input', async t => {
  const { workspaceRoot, publish, invoke } = await fixture(t)
  for (const token of ['subprocess', 'socket', 'pickle', 'importlib', 'ctypes', 'requests', 'http', 'urllib', 'os']) {
    const { args } = await publish('script', text => 'import ' + token + '\n' + text)
    await assert.rejects(invoke(args), { code: 'EXTENSION_AUDIT_FAILED' })
  }
  for (const code of [
    'eval("x")', 'exec("x")', '__import__("os")', 'open("../data")', 'compile("x", "x", "eval")',
    'os.system("echo")', 'path = "../data"', 'self.parameterAsSource({}, "INPUT", context)',
  ]) {
    const { args } = await publish('script', text => text.replace('radius = ', code + '\n            radius = '))
    await assert.rejects(invoke(args), { code: 'EXTENSION_AUDIT_FAILED' })
  }
  for (const change of [
    text => '<!DOCTYPE model [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + text.replace('Parcels', '&x;'),
    text => text.replace('native:fixgeometries"', 'script:arbitrary"'),
    text => text.replace('native:centroids"', 'native:package"'),
    text => text.replace('</Option>', '<script/></Option>'),
    text => text.replace('Parcels', 'https://example.invalid/path'),
  ]) {
    const { args } = await publish('model', change)
    await assert.rejects(invoke(args), { code: 'EXTENSION_AUDIT_FAILED' })
  }
  assert.deepEqual(await readdir(workspaceRoot), [])
})

async function trialFixture(t, kind) {
  const { root, workspaceRoot, invoke } = await fixture(t)
  const sample = join(workspaceRoot, 'input.gpkg')
  createInput(sample)
  const example = join(library, 'parcel-' + kind)
  const descriptor = JSON.parse(await readFile(join(example, 'descriptor.json'), 'utf8'))
  const source = join(workspaceRoot, 'candidate')
  await cp(join(example, 'payload'), source, { recursive: true })
  const request = {
    source, descriptor, params: kind === 'script' ? { DISTANCE: 10 } : {},
    inputs: { 'source.gpkg': await readFile(sample) },
    qgis: { layer: 'polygons', executable, executableSha256: sha(await readFile(executable)), backendVersion: '3.44.12-Solothurn' },
  }
  return { request, invoke, root, workspaceRoot }
}

for (const kind of ['script', 'model']) {
  test('private offline Processing trial verifies ' + kind + ' before separate human approval and signing', async t => {
    const { request, invoke, root, workspaceRoot } = await trialFixture(t, kind)
    const { source, descriptor } = request
    const trial = await runExtensionTrial(request)
    assert.equal(trial.passed, true, JSON.stringify(trial))
    assert.equal(trial.sandbox.backend, 'L1_OCI')
    assert.equal(trial.sandbox.network, 'none')
    const { value } = trial.readback.result
    assert.equal(value.artifact_kind, descriptor.contract.kind)
    assert.equal(value.manifest_sha256, trial.manifest_sha256)
    assert.equal(value.artifact_sha256, sha(await readFile(join(source, descriptor.contract.artifact))))
    assert.equal(value.input.sha256, sha(request.inputs['source.gpkg']))
    assert.equal(value.output.featureCount, 2)
    assert.equal(value.output.geometryType, kind === 'script' ? 'Polygon' : 'Point')
    assert.ok(value.qc.checks.includes('file_readback'))
    assert.equal(trial.readback.outputs[0].sha256, value.output.sha256)
    const { payload_sha256 } = await inspectExtensionPayload(source)
    assert.ok(verifyTrialReceipt(trial, descriptor, payload_sha256))
    await assert.rejects(invoke({ algorithmId: descriptor.contract.kind, extension_id: descriptor.extension_id,
      snapshot_id: value.snapshot_id, input: 'input.gpkg', output: 'result.gpkg', layer: 'polygons',
      parameters: request.params }), { code: 'EXTENSION_NOT_ACTIVE' })
    const release = { source, descriptor, trial, approval: { confirmed: true, approvedBy: 'reviewer' },
      storeRoot: join(root, 'reviewed'), keyDirectory: join(root, 'signer') }
    await assert.rejects(confirmAndMountExtension({ ...release, approval: { confirmed: false } }), { code: 'APPROVAL_REQUIRED' })
    await assert.rejects(confirmAndMountExtension({ ...release, trial: structuredClone(trial) }), { code: 'AUDIT_REQUIRED' })
    await assert.rejects(readdir(release.storeRoot), { code: 'ENOENT' })
    await assert.rejects(readdir(release.keyDirectory), { code: 'ENOENT' })
    assert.deepEqual((await readdir(workspaceRoot)).sort(), ['candidate', 'input.gpkg'])
    const { snapshot, publicKey } = await confirmAndMountExtension(release)
    await chmod(snapshot.snapshotDirectory, 0o700)
    await chmod(snapshot.payloadDirectory, 0o700)
    assert.equal(snapshot.manifest.descriptor.approval.review_digest, trial.trial_digest)
    assert.notEqual(snapshot.manifest.descriptor.snapshot_id, value.snapshot_id)
    assert.deepEqual(await verifyExtensionSnapshot(snapshot.snapshotDirectory, publicKey.pem), snapshot.manifest)
    for (const domain of ['release', 'dev-test']) {
      await assert.rejects(verifyExtensionSnapshot(snapshot.snapshotDirectory, publicKey.pem, domain), { code: 'KEY_INVALID' })
    }
    const signature = join(snapshot.snapshotDirectory, 'signature.json')
    await chmod(signature, 0o600)
    await writeFile(signature, (await readFile(signature, 'utf8')).replace(/"signature":"[0-9a-f]+"/, '"signature":"' + '0'.repeat(128) + '"'))
    await assert.rejects(verifyExtensionSnapshot(snapshot.snapshotDirectory, publicKey.pem), { code: 'SIGNATURE_INVALID' })
    await writeFile(join(source, descriptor.contract.artifact), 'changed')
    await assert.rejects(confirmAndMountExtension(release), { code: 'AUDIT_REQUIRED' })
  })
}

test('Processing trials reject missing authorization, non-OCI execution, altered adapters and unsafe models', async t => {
  const { request, root } = await trialFixture(t, 'model')
  const { publicKey } = generateKeyPairSync('ed25519')
  const snapshot_id = '1'.repeat(64)
  const forged = {
    snapshotDirectory: join(root, '.stage-forged', snapshot_id), snapshot_id, manifest_sha256: '2'.repeat(64),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), trialAuthorization: '0'.repeat(128),
    trust: { trustDomain: 'local-authoring', keyFingerprint: sha(publicKey.export({ type: 'spki', format: 'der' })),
      revocationCheckpoint: {} },
  }
  await assert.rejects(prepareCustomTrial(forged, { ...request.qgis, extension_id: request.descriptor.extension_id,
    algorithmId: 'qgis_model', parameters: {}, sha256: sha(request.inputs['source.gpkg']) }, t.signal),
  { code: 'CAPABILITY_NOT_APPROVED' })
  async function denied(change, code) {
    const trial = await runExtensionTrial({ ...request, ...change })
    assert.equal(trial.executed, false, JSON.stringify(trial))
    assert.equal(trial.error.code, code)
    assert.equal(verifyTrialReceipt(trial, request.descriptor, trial.payload_sha256), false)
  }
  await denied({ qgis: undefined }, 'INVALID_MANIFEST')
  await denied({ inputs: { '../source.gpkg': 'bad' } }, 'INVALID_MANIFEST')
  process.env.GIS_SANDBOX_MODE = 'L1_BWRAP'
  await denied({}, 'BACKEND_UNAVAILABLE')
  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  const model = join(request.source, request.descriptor.contract.artifact)
  await writeFile(model, (await readFile(model, 'utf8')).replace('native:centroids"', 'native:package"'))
  await denied({}, 'EXTENSION_AUDIT_FAILED')
  await writeFile(join(request.source, 'adapter.py'), 'def run(request): return {"value": {}, "files": []}')
  await denied({}, 'CAPABILITY_NOT_APPROVED')
})
