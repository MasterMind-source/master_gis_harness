/** Real workbench registration and offline codec dispatch through both sandbox profiles. */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { extensionRevocationPath, RevocationStore } from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import { CodecSnapshotStore } from '../src/codec-snapshot.ts'
import { FormatDecoder } from '../src/format-decode.ts'
import { resolveDecodeRequest } from '../src/format-decode-request.ts'

const toolName = 'gis_format_decode'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
const now = '2026-01-01T00:00:00Z'
const baseRequest = {
  input_path: 'samples.geoarray',
  variable: 'weather/temperature',
  time_slice: '2020-01-02T03:04:05Z',
  level: 850,
  crs: 'EPSG:4326',
  qa_mask: { variable: 'weather/quality', accepted_values: [0, 2] },
  target_grid: { bounds: [10, 20, 30, 40], width: 4, height: 3 },
}
const schema = {
  type: 'object', additionalProperties: false, required: ['increment'],
  properties: { increment: { type: 'integer' } },
}

async function workbench(t, useEnvironment = false) {
  const root = await mkdtemp(join(tmpdir(), 'gis-format-decode-'))
  const cwd = join(root, 'workspace')
  const storeRoot = join(root, 'store')
  const publicKeyPath = join(root, 'extension-public.pem')
  let ctx
  const vars = {
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: undefined,
    GIS_EXTENSION_STORE_ROOT: useEnvironment ? storeRoot : undefined,
    GIS_EXTENSION_PUBLIC_KEY_PATH: useEnvironment ? publicKeyPath : undefined,
    GIS_EXTENSION_TRUST_DOMAIN: undefined, GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH: undefined,
  }
  const savedEnv = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  function setEnv(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  t.after(async () => {
    try { await ctx?.fiber.dispose() }
    finally {
      setEnv(savedEnv)
      await rm(root, { recursive: true, force: true })
    }
  })
  setEnv(vars)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }))
  await mkdir(cwd)
  await mkdir(join(storeRoot, 'snapshots'), { recursive: true })
  const log = extensionRevocationPath(storeRoot)
  RevocationStore.initialize(log, publicKey)
  const revoke = target => RevocationStore.open(log, publicKey).revoke(target, privateKey)
  await writeFile(join(cwd, baseRequest.input_path), '2,3,5')
  const configPath = join(root, 'cordis.yml')
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const config = {
    python: '/usr/bin/python3', runtimeManifest: join(root, 'runtime.json'), workspaceRoot: cwd,
    maxFileBytes: 268435456, maxBatchBytes: 268435456, maxFeatures: 10000,
    maxCells: 64000000, maxOutputBytes: 268435456, timeoutMs: 45_000,
    ...(useEnvironment ? {} : { extensions: { storeRoot, publicKeyPath } }),
  }
  const modules = ['session', 'system-prompt', 'tools', 'tool-executor-native']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
  await writeFile(configPath, JSON.stringify([...modules, { id: 'gis-io-convert', name: entry, entry, config }]))
  ctx = await boot('format-decode-fixture', configPath, [], undefined, import.meta.url)

  async function snapshot({
    extension_id = 'geoarray', version = '1', kind = 'codec', image_profile = 'cpu', capability_tags = ['geoarray', 'fixture.geoarray'],
    signer = privateKey, fingerprintKey = publicKey, outputFault, trustDomain = 'local-authoring',
  } = {}) {
    const body = image_profile === 'sci'
      ? '    import numpy\n    samples = (numpy.array(samples, dtype=numpy.int32) + increment).tolist()'
      : '    samples = [sample + increment for sample in samples]'
    const extra = outputFault === 'undeclared' ? '    Path("/output/undeclared.txt").write_text("extra")\n' : ''
    const names = outputFault === 'two-files' ? '["decoded.txt", "second.txt"]' : '["decoded.txt"]'
    const second = outputFault === 'two-files' ? '    Path("/output/second.txt").write_text("b" * 500)\n' : ''
    const source = `from pathlib import Path
import socket

def run(request):
    assert request["protocol"] == "gis.extension.invoke.v1"
    assert request["kind"] == "codec"
    assert request["output_dir"] == "/output"
    decode = request["decode"]
    assert decode["input_path"] == request["inputs"]["source"] == "/input/source.geoarray"
    samples = [int(item) for item in Path(decode["input_path"]).read_text().split(",")]
    increment = request["params"]["increment"]
${body}
    Path("/output/decoded.txt").write_text(",".join(map(str, samples)))
${extra}${second}    return {"value": {"samples": samples, "version": "${version}", "interfaces": sorted(name for _, name in socket.if_nameindex()), "decode": decode}, "files": ${names}}
`
    const path = 'codec.py'
    const files = [{ path, size_bytes: Buffer.byteLength(source), sha256: sha(source) }]
    const payload_sha256 = sha(canonical(files))
    const descriptor = {
      extension_id, version, kind, image_profile, capability_tags, created_at: now, schema, trustDomain,
      entrypoint: { runtime: 'python', module: 'codec', callable: 'run' },
      contract: { output_schema: {
        type: 'object', required: ['samples'], properties: { samples: { type: 'array', items: { type: 'integer' } } },
      } },
      approval: { approved_by: 'fixture', approved_at: now, review_digest: sha('review'), payload_sha256 },
    }
    const snapshot_id = sha(canonical({ descriptor, payload_sha256 }))
    const directory = join(storeRoot, 'snapshots', snapshot_id)
    await mkdir(join(directory, 'payload'), { recursive: true })
    const payload = join(directory, 'payload', path)
    await writeFile(payload, source)
    const manifest = join(directory, 'manifest.json')
    const raw = canonical({
      format: 'gis.extension.snapshot.v1', descriptor: { ...descriptor, snapshot_id }, files, payload_sha256,
    })
    const manifest_sha256 = sha(raw)
    await writeFile(manifest, raw)
    const signature = join(directory, 'signature.json')
    await writeFile(signature, canonical({
      algorithm: 'Ed25519', key_fingerprint: sha(fingerprintKey.export({ type: 'spki', format: 'der' })),
      manifest_sha256, signature: sign(null, Buffer.from(raw), signer).toString('hex'),
    }))
    return { extension_id, snapshot_id, manifest_sha256, manifest, payload, signature }
  }

  async function activate(rows) {
    const extensions = Object.fromEntries(rows.map(([item, enabled = true, previous = []]) => [
      item.extension_id, { snapshot_id: item.snapshot_id, enabled, previous_snapshot_ids: previous },
    ]))
    const replacement = join(storeRoot, '.active-next.json')
    await writeFile(replacement, canonical({ format: 'gis.extension.active.v1', extensions }))
    await rename(replacement, join(storeRoot, 'active.json'))
  }

  const signal = AbortSignal.timeout(120_000)
  const tool = ctx.tools.get(toolName)
  assert.ok(tool)
  assert.ok(ctx.tools.get('gis_io_convert.batch'))
  const agent = { ctx, session: ctx.sessions.create('format-decode-fixture', { meta: { cwd } }) }
  const argumentsFor = args => ({ ...baseRequest, format: 'geoarray', params: { increment: 4 }, ...args })
  const run = (args, exec = { agent, signal }) => tool.execute(argumentsFor(args), exec)
  const call = async args => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'decode', name: toolName, arguments: JSON.stringify(argumentsFor(args)) }], agent, signal,
    })
    assert.equal(batch.results[0].result.isError, false, JSON.stringify(batch.results[0].result))
    return batch.results[0].result.value
  }
  return { revoke, store: new CodecSnapshotStore(storeRoot, publicKeyPath), ctx, cwd, storeRoot, snapshot, activate, run, call, signal }
}

test('native selectors can be resolved from the dataset and multidimensional codecs still require explicit selectors', () => {
  const parsed = resolveDecodeRequest({ ...baseRequest, format: 'netcdf' })
  assert.deepEqual(parsed.selectors, { ...Object.fromEntries(Object.entries(baseRequest).slice(1)),
    max_decompressed_bytes: 67_108_864, max_chunks: 4096,
  })
  for (const [format, input_path] of [['netcdf', 'data.nc'], ['hdf5', 'data.h5'], ['zarr', 'data.zarr']]) {
    assert.equal(resolveDecodeRequest({ input_path }).format, format)
    for (const field of ['variable', 'time_slice', 'level', 'crs', 'target_grid']) {
      assert.throws(() => resolveDecodeRequest({ ...baseRequest, input_path, params: {}, [field]: undefined }), {
        code: 'AMBIGUOUS_FORMAT_REQUEST', fields: [field],
      }, format)
    }
  }
  assert.throws(() => resolveDecodeRequest({ ...baseRequest, input_path: 'data.nc', format: 'other', crs: undefined }), {
    code: 'AMBIGUOUS_FORMAT_REQUEST', fields: ['crs'],
  })
  assert.throws(() => resolveDecodeRequest(baseRequest), { code: 'AMBIGUOUS_FORMAT_REQUEST', fields: ['format'] })
  for (const invalid of [
    { input_path: '../outside' }, { input_path: '/tmp/input' }, { output_dir: '.ssh/results' },
    { output_dir: 'out', output_path: 'other' }, { variable: ' ' }, { time_slice: 'last' }, { time_slice: -1 },
    { level: Infinity }, { crs: 'auto' }, { qa_mask: { variable: 'flags', accepted_values: [1, 1] } },
    { target_grid: { bounds: [0, 0, 0, 1], width: 5, height: 5 } }, { max_decompressed_bytes: 536_870_913 },
    { max_chunks: 65_537 }, { max_chunks: 0 }, { snapshot_id: '../../path' }, { unknown: true },
    { codec_extension_id: 'codec', extension_id: 'other' }, { params: {}, codec_params: {} },
  ]) {
    assert.throws(() => resolveDecodeRequest({ ...baseRequest, format: 'netcdf', ...invalid }), { code: 'INVALID_FORMAT_REQUEST' })
  }
})

test('the built-in decoder table receives validated requests for a registered format', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'gis-builtin-decode-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const expected = { format: 'netcdf', value: { temperature: 20 }, files: [] }
  const decoder = new FormatDecoder({ workspaceRoot: cwd, timeoutMs: 1000, maxFileBytes: 1000, maxOutputBytes: 1000 },
    new Map([['netcdf', async (request, workspace) => {
      assert.equal(request.selectors.variable, baseRequest.variable)
      assert.equal(request.selectors.max_chunks, 4096)
      assert.equal(workspace, cwd)
      return expected
    }]]))
  t.after(() => decoder.dispose())
  assert.deepEqual(await decoder.decode({ ...baseRequest, format: 'netcdf' }, cwd, new AbortController().signal), expected)
})

test('CPU codec decodes staged bytes, publishes verified outputs and follows atomic hot-switches', async t => {
  const f = await workbench(t)
  const v1 = await f.snapshot()
  const v2 = await f.snapshot({ version: '2' })
  const operator = await f.snapshot({ extension_id: 'operator', kind: 'operator' })
  await f.activate([[v1], [operator]])
  const first = await f.call({ output_dir: 'decoded' })
  assert.deepEqual(first.value.decode, {
    ...baseRequest, format: 'geoarray', input_path: '/input/source.geoarray',
    max_decompressed_bytes: 67_108_864, max_chunks: 4096,
  })
  assert.deepEqual(first.value.samples, [6, 7, 9])
  assert.deepEqual(first.value.interfaces, ['lo'])
  assert.equal(first.snapshot_id, v1.snapshot_id)
  assert.equal(first.manifest_sha256, v1.manifest_sha256)
  assert.equal(first.extension_id, v1.extension_id)
  assert.equal(first.image, 'cpu')
  assert.equal(first.sandbox.backend, 'L1_BWRAP')
  assert.equal(first.sandbox.network, 'none')
  assert.equal(first.sandbox.readback_verified, true)
  assert.deepEqual(first.files, [{ path: 'decoded/decoded.txt', size_bytes: 5, sha256: sha('6,7,9') }])
  assert.equal(await readFile(join(f.cwd, first.files[0].path), 'utf8'), '6,7,9')
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, 'decoded/result.json'), 'utf8')).value, first.value)

  await f.activate([[v2, true, [v1.snapshot_id]]])
  const second = await f.run({ extension_id: 'geoarray', output_path: 'copied.txt', params: undefined, codec_params: { increment: 5 } })
  assert.equal(second.value.version, '2')
  assert.equal(second.files[0].path, 'copied.txt')
  assert.equal(await readFile(join(f.cwd, 'copied.txt'), 'utf8'), '7,8,10')
  await assert.rejects(f.run({ output_path: 'copied.txt' }), { code: 'OUTPUT_EXISTS' })
  assert.equal(await readFile(join(f.cwd, 'copied.txt'), 'utf8'), '7,8,10')
  const pin = { codec_extension_id: v1.extension_id, snapshot_id: v1.snapshot_id, expected_manifest_sha256: v1.manifest_sha256 }
  await assert.rejects(f.run(pin), { code: 'EXTENSION_NOT_ACTIVE' })
  await rm(join(f.storeRoot, 'active.json'))
  await assert.rejects(f.run({ codec_extension_id: v1.extension_id }), { code: 'EXTENSION_NOT_ACTIVE' })
  await assert.rejects(f.run(pin), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.deepEqual((await readdir(f.cwd)).sort(), ['copied.txt', 'decoded', 'samples.geoarray'])
  const tools = f.ctx.tools
  await f.ctx.fiber.dispose()
  assert.equal(tools.get(toolName), undefined)
})

test('the scientific codec decodes with NumPy in pinned sci v9 OCI and publishes its artifact', async t => {
  const f = await workbench(t, true)
  const sci = await f.snapshot({ image_profile: 'sci' })
  await f.activate([[sci]])
  const result = await f.call({ format: undefined, capability_tag: 'fixture.geoarray', output_path: 'scientific.txt' })
  assert.equal(result.format, 'fixture.geoarray')
  assert.deepEqual(result.value.samples, [6, 7, 9])
  assert.deepEqual(result.value.interfaces, ['lo'])
  assert.equal(result.image, 'sci')
  assert.equal(result.sandbox.backend, 'L1_OCI')
  assert.equal(result.sandbox.image, 'gis-oci-sci:v9')
  assert.equal(result.sandbox.network, 'none')
  assert.equal(result.sandbox.readback_verified, true)
  assert.equal(result.files[0].sha256, sha('6,7,9'))
  assert.equal(await readFile(join(f.cwd, 'scientific.txt'), 'utf8'), '6,7,9')
})

test('unverified selections, ambiguous matches and invalid output sets cannot publish', async t => {
  const f = await workbench(t)
  const v1 = await f.snapshot()
  const other = await f.snapshot({ extension_id: 'other' })
  const operator = await f.snapshot({ extension_id: 'operator', kind: 'operator' })
  const pin = { codec_extension_id: v1.extension_id, snapshot_id: v1.snapshot_id, output_dir: 'refused' }
  await f.activate([[v1], [other], [operator]])
  await assert.rejects(f.run({}), { code: 'AMBIGUOUS_CODEC' })
  await assert.rejects(f.run({ capability_tag: 'fixture.geoarray' }), { code: 'AMBIGUOUS_CODEC' })
  await assert.rejects(f.run({ extension_id: 'operator' }), { code: 'EXTENSION_WRONG_KIND' })
  await assert.rejects(f.run({ snapshot_id: operator.snapshot_id }), { code: 'EXTENSION_WRONG_KIND' })
  await assert.rejects(f.run({ ...pin, expected_manifest_sha256: '0'.repeat(64) }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await assert.rejects(f.run({ ...pin, codec_extension_id: 'other' }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await assert.rejects(f.run({ ...pin, format: 'other' }), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await assert.rejects(f.run({ ...pin, params: { increment: 'invalid-test-value' } }), error => {
    assert.equal(error.code, 'INVALID_CODEC_PARAMS')
    assert.deepEqual(error.fields, ['params'])
    assert.deepEqual(error.details, { required: [{ field: 'increment', type: 'integer' }] })
    assert.doesNotMatch(error.message, /invalid-test-value/u)
    return true
  })
  await assert.rejects(f.run({ format: 'netcdf', variable: undefined }), { code: 'AMBIGUOUS_FORMAT_REQUEST' })
  await assert.rejects(f.run(pin, { signal: f.signal }), { code: 'WORKSPACE_REQUIRED' })
  await symlink(baseRequest.input_path, join(f.cwd, 'linked.geoarray'))
  await assert.rejects(f.run({ ...pin, input_path: 'linked.geoarray' }), { code: 'PATH_DENIED' })
  await assert.rejects(f.run({ ...pin, output_dir: 'linked.geoarray/output' }), { code: 'PATH_DENIED' })
  await rm(join(f.cwd, 'linked.geoarray'))
  await f.activate([[v1, false]])
  await assert.rejects(f.run({ codec_extension_id: v1.extension_id }), { code: 'EXTENSION_NOT_ACTIVE' })
  await rm(v1.signature)
  await assert.rejects(f.run(pin), { code: 'EXTENSION_SNAPSHOT_INVALID' })

  const keys = generateKeyPairSync('ed25519')
  const wrongKey = await f.snapshot({ version: '2', signer: keys.privateKey, fingerprintKey: keys.publicKey })
  const wrongSignature = await f.snapshot({ version: '3', signer: keys.privateKey })
  for (const item of [wrongKey, wrongSignature]) {
    await assert.rejects(f.run({ ...pin, snapshot_id: item.snapshot_id }), { code: 'EXTENSION_SIGNATURE_INVALID' })
  }
  const tampered = await f.snapshot({ version: '4' })
  await f.activate([[tampered]])
  await writeFile(tampered.payload, (await readFile(tampered.payload, 'utf8')).replace('"version": "4"', '"version": "5"'))
  await assert.rejects(f.run({ ...pin, snapshot_id: tampered.snapshot_id }), { code: 'EXTENSION_SNAPSHOT_INVALID' })
  const unlisted = await f.snapshot({ version: '5', outputFault: 'undeclared' })
  await f.activate([[unlisted]])
  await assert.rejects(f.run({ ...pin, snapshot_id: unlisted.snapshot_id }), { code: 'OUTPUT_QC_FAILED' })
  const multiple = await f.snapshot({ version: '6', outputFault: 'two-files' })
  await f.activate([[multiple]])
  await assert.rejects(f.run({ snapshot_id: multiple.snapshot_id, output_path: 'refused.txt' }), { code: 'INVALID_CODEC_OUTPUT' })
  await assert.rejects(f.run({ snapshot_id: multiple.snapshot_id, max_decompressed_bytes: 600 }), { code: 'BUDGET_EXCEEDED' })
  assert.deepEqual(await readdir(f.cwd), ['samples.geoarray'])
})

test('codec denies inactive, cross-domain and revoked execution and exposes frozen inspection evidence', async t => {
  const f = await workbench(t)
  const item = await f.snapshot()
  const foreign = await f.snapshot({ version: 'other-domain', trustDomain: 'dev-test' })
  const pin = { codec_extension_id: item.extension_id, snapshot_id: item.snapshot_id }
  const resume = { mode: 'approval-resume', expectedManifestSha256: item.manifest_sha256 }
  await f.activate([[item, false]])
  await assert.rejects(f.run(pin), { code: 'EXTENSION_NOT_ACTIVE' })
  assert.equal((await f.store.inspectSnapshot(item.snapshot_id, resume, f.signal)).executable, false)
  await assert.rejects(f.store.inspectSnapshot(item.snapshot_id,
    { ...resume, expectedManifestSha256: '0'.repeat(64) }, f.signal), { code: 'EXTENSION_MANIFEST_MISMATCH' })
  await f.activate([[foreign]])
  await assert.rejects(f.run({ ...pin, snapshot_id: foreign.snapshot_id }), { code: 'EXTENSION_SIGNATURE_INVALID' })
  await f.activate([[item]])
  const selected = await f.store.select({ extension_id: item.extension_id, snapshot_id: item.snapshot_id }, f.signal)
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
