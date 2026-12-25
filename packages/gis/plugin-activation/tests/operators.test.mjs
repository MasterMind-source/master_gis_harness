import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { extensionRevocationPath, RevocationStore } from '@deepseek-ai/dsh-gis-agent-plugin-creation'

import { ApprovedExtensionStore } from '../src/approved-extensions.ts'

const name = 'gis_extension_run_operator'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
const created_at = '2026-01-01T00:00:00Z'
const tags = ['fixture.analysis']
const schema = {
  type: 'object', required: ['label'], additionalProperties: false, properties: { label: { type: 'string' } },
}

async function fixture(t, configSource = 'config') {
  const root = await mkdtemp(join(tmpdir(), 'gis-operator-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  const storeRoot = join(root, 'extensions')
  const publicKeyPath = join(root, 'extension-public.pem')
  const environment = {
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: undefined,
    GIS_EXTENSION_STORE_ROOT: configSource === 'environment' ? storeRoot : undefined,
    GIS_EXTENSION_PUBLIC_KEY_PATH: configSource === 'environment' ? publicKeyPath : undefined,
    GIS_EXTENSION_TRUST_DOMAIN: undefined, GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH: undefined,
  }
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }))
  await mkdir(cwd)
  await mkdir(join(storeRoot, 'snapshots'), { recursive: true })
  const log = extensionRevocationPath(storeRoot)
  RevocationStore.initialize(log, publicKey)
  const revoke = target => RevocationStore.open(log, publicKey).revoke(target, privateKey)
  const configPath = join(root, 'cordis.yml')
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const modules = ['plugin-manager', 'session', 'system-prompt', 'tools']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
  await writeFile(configPath, JSON.stringify([...modules, {
    id: 'gis-plugin-activation', name: entry, entry,
    config: {
      schemaVersion: 1, revision: 'operators-fixture',
      ...(configSource === 'config' && { extensions: { storeRoot, publicKeyPath, timeoutMs: 30_000 } }),
      entries: [{ id: 'gis-plugin-activation', binding: null, requires: [], optional: [], readiness: 'not-required' }],
    },
  }]))
  const ctx = await boot('operator-fixture', configPath, [], context => {
    context.provide('profileContext', { name: 'operator-fixture', dir: root, cwd, home: root, startedBundles: [], overlays: [] })
  }, import.meta.url)
  t.after(() => ctx.fiber.dispose())

  async function snapshot({
    extension_id = 'fixture', version = '1', kind = 'operator', image_profile = 'cpu', capability_tags = tags,
    signingKey = privateKey, signatureKey = publicKey, trustDomain = 'local-authoring',
  } = {}) {
    const science = image_profile === 'sci' ? '    import numpy\n    result["total"] = int(numpy.array([1, 2, 3]).sum())\n' : ''
    const source = `from pathlib import Path
import socket

def run(request):
    assert request["protocol"] == "gis.extension.invoke.v1"
    assert request["kind"] == "operator"
    assert request["output_dir"] == "/output"
    result = {"version": "${version}", "label": request["params"]["label"], "interfaces": sorted(name for _, name in socket.if_nameindex())}
    files = []
    if "sample.txt" in request["inputs"]:
        assert request["inputs"]["sample.txt"] == "/input/sample.txt"
        data = Path(request["inputs"]["sample.txt"]).read_text()
        Path("/output/artifact.txt").write_text(data)
        files.append("artifact.txt")
${science}    return {"value": result, "files": files}
`
    const path = 'fixture_operator.py'
    const files = [{ path, size_bytes: Buffer.byteLength(source), sha256: sha(source) }]
    const payload_sha256 = sha(canonical(files))
    const descriptor = {
      extension_id, version, kind, image_profile, capability_tags, created_at, schema, trustDomain,
      entrypoint: { runtime: 'python', module: 'fixture_operator', callable: 'run' },
      contract: { output_schema: { type: 'object', required: ['version'], properties: { version: { type: 'string' } } } },
      approval: { approved_by: 'fixture', approved_at: created_at, review_digest: sha('review'), payload_sha256 },
    }
    const snapshot_id = sha(canonical({ descriptor, payload_sha256 }))
    const directory = join(storeRoot, 'snapshots', snapshot_id)
    await mkdir(join(directory, 'payload'), { recursive: true })
    const payload = join(directory, 'payload', path)
    await writeFile(payload, source)
    const raw = canonical({
      format: 'gis.extension.snapshot.v1', descriptor: { ...descriptor, snapshot_id }, files, payload_sha256,
    })
    const manifest_sha256 = sha(raw)
    await writeFile(join(directory, 'manifest.json'), raw)
    const signature = join(directory, 'signature.json')
    await writeFile(signature, canonical({
      algorithm: 'Ed25519', key_fingerprint: sha(signatureKey.export({ type: 'spki', format: 'der' })),
      manifest_sha256, signature: sign(null, Buffer.from(raw), signingKey).toString('hex'),
    }))
    return { extension_id, snapshot_id, manifest_sha256, payload, signature }
  }

  async function activate(rows) {
    const extensions = Object.fromEntries(rows.map(([item, enabled = true, previous = []]) => [
      item.extension_id, { snapshot_id: item.snapshot_id, enabled, previous_snapshot_ids: previous },
    ]))
    const replacement = join(storeRoot, '.next-active.json')
    await writeFile(replacement, canonical({ format: 'gis.extension.active.v1', extensions }))
    await rename(replacement, join(storeRoot, 'active.json'))
  }

  const signal = AbortSignal.timeout(90_000)
  const set = ctx.tools
  const tool = set.get(name)
  if (configSource !== 'none') {
    assert.ok(tool, 'The Loader registers the configured business tool')
    assert.equal(set.schemas().find(schema => schema.name === name).parameters.properties.snapshot_id.type, 'string')
  }
  const agent = { session: ctx.sessions.create('operator-fixture', { meta: { cwd } }) }
  const run = (args, exec = { agent, signal }) => tool.execute({ params: { label: 'test' }, ...args }, exec)
  return { root, cwd, ctx, run, snapshot, activate, signal, set, revoke, storeRoot,
    store: new ApprovedExtensionStore(storeRoot, publicKeyPath) }
}

test('approved inventory distinguishes an unconfigured store from a configured empty store', async t => {
  const { ctx } = await fixture(t, 'none')
  const service = ctx.gisPluginActivation
  assert.equal(service.approvedExtensionsConfigured, false)
  assert.deepEqual(await service.listApprovedExtensions(), [])
})

test('configured inventory rejects a missing or invalid store root and accepts a healthy empty directory', async t => {
  const { ctx, storeRoot } = await fixture(t)
  const service = ctx.gisPluginActivation
  assert.equal(service.approvedExtensionsConfigured, true)
  assert.deepEqual(await service.listApprovedExtensions(), [])
  await rm(storeRoot, { recursive: true })
  await assert.rejects(service.listApprovedExtensions(), { code: 'INVALID_EXTENSION_ACTIVE' })
  await writeFile(storeRoot, 'unavailable')
  await assert.rejects(service.listApprovedExtensions(), { code: 'INVALID_EXTENSION_ACTIVE' })
})

test('approved inventory revalidates newly mounted snapshots and current revocations', async t => {
  const f = await fixture(t)
  const service = f.ctx.gisPluginActivation
  assert.equal(service.approvedExtensionsConfigured, true)
  assert.deepEqual(await service.listApprovedExtensions(), [])
  const item = await f.snapshot()
  await f.activate([[item]])
  const [approved] = await service.listApprovedExtensions()
  assert.equal(approved.extension_id, item.extension_id)
  assert.equal(approved.snapshot_id, item.snapshot_id)
  assert.equal(approved.manifest_sha256, item.manifest_sha256)
  f.revoke({ by: 'snapshotId', value: item.snapshot_id, trustDomain: 'local-authoring' })
  await assert.rejects(service.listApprovedExtensions(), { code: 'EXTENSION_REVOKED' })
  await f.activate([[item, false]])
  assert.deepEqual(await service.listApprovedExtensions(), [])
})

test('approved inventory reads overlap and disposal drains a cancelled read', async t => {
  const { ctx } = await fixture(t)
  const service = ctx.gisPluginActivation
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  const list = ApprovedExtensionStore.prototype.list
  const controller = new AbortController()
  t.mock.method(ApprovedExtensionStore.prototype, 'list', async function (filter, signal) {
    if (filter.kind !== 'operator') return list.call(this, filter, signal)
    signal.addEventListener('abort', () => cancelled.resolve(signal), { once: true })
    started.resolve()
    return release.promise
  })
  const first = assert.rejects(service.listApprovedExtensions({ kind: 'operator' }, controller.signal), { name: 'AbortError' })
  await started.promise
  let disposal
  try {
    assert.deepEqual(await service.listApprovedExtensions({ kind: 'codec' }), [])
    let disposed = false
    disposal = ctx.fiber.dispose().then(() => { disposed = true })
    await Promise.race([cancelled.promise, disposal])
    assert.equal(disposed, false)
    assert.equal((await cancelled.promise).aborted, true)
    await assert.rejects(service.listApprovedExtensions(), { code: 'CANCELLED' })
  } finally {
    controller.abort()
    release.resolve([])
    await Promise.all([disposal, first])
  }
})

test('the composed CPU operator follows active.json and requires active pins for verified file publication', async t => {
  const f = await fixture(t)
  const service = f.ctx.gisPluginActivation
  assert.deepEqual(await service.listApprovedExtensions(), [])
  const v1 = await f.snapshot()
  const v2 = await f.snapshot({ version: '2' })
  const codec = await f.snapshot({ extension_id: 'codec', kind: 'codec' })
  await f.activate([[v1, true], [codec, true]])
  await writeFile(join(f.cwd, 'source.txt'), 'staged data')
  const first = await f.run({
    capability_tag: tags[0], inputs: { 'sample.txt': 'source.txt' }, output_dir: 'published',
  })
  assert.deepEqual(first.value, { version: '1', label: 'test', interfaces: ['lo'] })
  assert.equal(first.snapshot_id, v1.snapshot_id)
  assert.equal(first.manifest_sha256, v1.manifest_sha256)
  assert.equal(first.image, 'cpu')
  assert.equal(first.sandbox.backend, 'L1_BWRAP')
  assert.equal(first.sandbox.network, 'none')
  assert.equal(first.sandbox.readback_verified, true)
  assert.deepEqual(first.files, [{ path: 'published/artifact.txt', size_bytes: 11, sha256: sha('staged data') }])
  assert.equal(await readFile(join(f.cwd, first.files[0].path), 'utf8'), 'staged data')
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'published/result.json'), 'utf8')).value, first.value)
  const [approved] = await service.listApprovedExtensions({ kind: 'operator', capability: tags[0] })
  assert.equal(approved.extension_id, 'fixture')
  assert.equal(approved.snapshot_id, first.snapshot_id)
  assert.equal(approved.manifest_sha256, first.manifest_sha256)
  assert.equal(approved.image_profile, 'cpu')
  assert.deepEqual(approved.schema, schema)
  assert.equal(Object.hasOwn(approved, 'snapshotDirectory'), false)
  assert.equal((await service.listApprovedExtensions({ kind: 'codec' }))[0].extension_id, 'codec')
  assert.deepEqual(await service.listApprovedExtensions({ capability: 'other' }), [])

  await f.activate([[v2, true, [v1.snapshot_id]], [codec, true]])
  assert.equal((await f.run({ extension_id: 'fixture' })).value.version, '2')
  const pin = { extension_id: approved.extension_id, snapshot_id: approved.snapshot_id, expected_manifest_sha256: approved.manifest_sha256 }
  await assert.rejects(service.runOperator({ ...pin, params: { label: 'test' } }, f.cwd, f.signal),
    { code: 'EXTENSION_NOT_ACTIVE' })
  await f.activate([[v2, false], [codec, true]])
  await assert.rejects(f.run({ extension_id: 'fixture' }), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.deepEqual(await service.listApprovedExtensions({ kind: 'operator' }), [])
  await f.activate([[v1, true, [v2.snapshot_id]]])
  assert.equal((await f.run({ extension_id: 'fixture' })).value.version, '1')
  await f.activate([])
  await assert.rejects(f.run({ extension_id: 'fixture' }), { code: 'EXTENSION_NOT_ACTIVE' })
  await assert.rejects(f.run(pin), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.deepEqual((await readdir(f.cwd)).sort(), ['published', 'source.txt'])
  await f.ctx.fiber.dispose()
  assert.equal(f.set.get(name), undefined)
})

test('the scientific operator runs against the pinned sci v9 image with no network', async t => {
  const f = await fixture(t, 'environment')
  const sci = await f.snapshot({ image_profile: 'sci' })
  await f.activate([[sci, true]])
  const result = await f.run({ extension_id: sci.extension_id })
  assert.deepEqual(result.value, { version: '1', label: 'test', interfaces: ['lo'], total: 6 })
  assert.equal(result.image, 'sci')
  assert.equal(result.sandbox.backend, 'L1_OCI')
  assert.equal(result.sandbox.image, 'gis-oci-sci:v9')
  assert.equal(result.sandbox.network, 'none')
  assert.deepEqual(await readdir(f.cwd), [])
})

test('discovery and execution refuse ambiguous, unsigned, tampered, disabled and mismatched snapshots', async t => {
  const f = await fixture(t)
  const v1 = await f.snapshot()
  const other = await f.snapshot({ extension_id: 'other' })
  const codec = await f.snapshot({ extension_id: 'codec', kind: 'codec' })
  const pin = { extension_id: v1.extension_id, snapshot_id: v1.snapshot_id }
  await f.activate([[v1, true], [other, true], [codec, true]])
  await assert.rejects(f.run({ capability_tag: tags[0] }), { code: 'AMBIGUOUS_EXTENSION_CAPABILITY' })
  await assert.rejects(f.run({ extension_id: 'codec' }), { code: 'EXTENSION_WRONG_KIND' })
  await assert.rejects(f.run({ extension_id: 'codec', snapshot_id: codec.snapshot_id }), { code: 'EXTENSION_WRONG_KIND' })
  await assert.rejects(f.run({ ...pin, expected_manifest_sha256: '0'.repeat(64) }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await assert.rejects(f.run({ ...pin, extension_id: 'other' }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await assert.rejects(f.run({ ...pin, params: { label: 123 } }), { code: 'INVALID_EXTENSION_REQUEST' })
  await assert.rejects(f.run({ ...pin, output_dir: '../wrong' }), { code: 'INVALID_EXTENSION_REQUEST' })
  await assert.rejects(f.run(pin, { signal: f.signal }), { code: 'EXTENSION_WORKSPACE_REQUIRED' })

  await f.activate([[v1, false]])
  await assert.rejects(f.run({ extension_id: v1.extension_id }), { code: 'EXTENSION_NOT_ACTIVE' })
  await rm(v1.signature)
  await assert.rejects(f.run(pin), { code: 'EXTENSION_SNAPSHOT_INVALID' })
  await f.activate([[v1, true]])
  await assert.rejects(f.ctx.gisPluginActivation.listApprovedExtensions(), { code: 'EXTENSION_SNAPSHOT_INVALID' })

  const keys = generateKeyPairSync('ed25519')
  const wrong = await f.snapshot({ version: '3', signingKey: keys.privateKey, signatureKey: keys.publicKey })
  await assert.rejects(f.run({ ...pin, snapshot_id: wrong.snapshot_id }), { code: 'EXTENSION_SIGNATURE_INVALID' })
  const wrongSignature = await f.snapshot({ version: '4', signingKey: keys.privateKey })
  await assert.rejects(f.run({ ...pin, snapshot_id: wrongSignature.snapshot_id }), { code: 'EXTENSION_SIGNATURE_INVALID' })
  const tampered = await f.snapshot({ version: '5' })
  await writeFile(tampered.payload, (await readFile(tampered.payload, 'utf8')).replace('version": "5', 'version": "6'))
  await assert.rejects(f.run({ ...pin, snapshot_id: tampered.snapshot_id }), { code: 'EXTENSION_SNAPSHOT_INVALID' })
  assert.deepEqual(await readdir(f.cwd), [])
})

test('operator denies inactive, cross-domain and revoked execution and exposes frozen inspection evidence', async t => {
  const f = await fixture(t)
  const item = await f.snapshot()
  const foreign = await f.snapshot({ version: 'other-domain', trustDomain: 'dev-test' })
  const pin = { extension_id: item.extension_id, snapshot_id: item.snapshot_id }
  const resume = { mode: 'approval-resume', expectedManifestSha256: item.manifest_sha256 }
  await f.activate([[item, false]])
  await assert.rejects(f.run(pin), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.equal((await f.store.inspectSnapshot(item.snapshot_id, resume, f.signal)).executable, false)
  await assert.rejects(f.store.inspectSnapshot(item.snapshot_id,
    { ...resume, expectedManifestSha256: '0'.repeat(64) }, f.signal), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await f.activate([[foreign]])
  await assert.rejects(f.run({ ...pin, snapshot_id: foreign.snapshot_id }), { code: 'EXTENSION_SIGNATURE_INVALID' })
  await f.activate([[item]])
  const selected = await f.store.operator(pin, f.signal)
  assert.equal(selected.mount.trust.trustDomain, 'local-authoring')
  assert.equal(selected.mount.trust.revocationCheckpoint.sequence, 0)
  f.revoke({ by: 'snapshotId', value: item.snapshot_id, trustDomain: 'local-authoring' })
  await assert.rejects(f.run(pin), { code: 'EXTENSION_REVOKED' })
  await assert.rejects(f.store.inspectSnapshot(item.snapshot_id, resume, f.signal), { code: 'EXTENSION_REVOKED' })
  await rm(dirname(item.payload), { recursive: true })
  const audit = await f.store.inspectSnapshot(item.snapshot_id, { mode: 'historical-audit' }, f.signal)
  assert.deepEqual(Object.keys(audit).sort(), ['checkpoint', 'executable', 'extensionId', 'keyFingerprint',
    'manifestSha256', 'mode', 'pluginDigest', 'reviewDigest', 'revoked', 'snapshotId', 'trustDomain', 'version'])
  assert.equal(audit.revoked, true)
  assert.equal(audit.executable, false)
  assert.ok(Object.isFrozen(audit) && Object.isFrozen(audit.checkpoint))
})
