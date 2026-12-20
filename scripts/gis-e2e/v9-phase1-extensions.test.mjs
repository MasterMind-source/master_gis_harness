/** Phase 1 acceptance with the native workbench, signed snapshots and offline workers. */
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm from '@deepseek-ai/dsh-llm'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import Planning, { compileGisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning'
import {
  confirmAndMountExtension, exportExtensionBundle, ExtensionSnapshotStore, importExternalExtensionBundle,
  initializeExtensionSigningKey, inspectExtensionPayload, runExtensionTrial, verifyTrialReceipt,
} from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import * as Convert from '@deepseek-ai/dsh-gis-io-convert'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import * as Policy from '@deepseek-ai/dsh-gis-workbench-policy'
import { GisWorkflowRunner } from '../../packages/schedule/schedule/src/workflow-runner.ts'
import { nativeHost } from '../gis-data-contracts/native-host.mjs'

const codecTool = 'gis_format_decode'
const operatorTool = 'gis_extension_run_operator'
const operatorTag = 'phase1:measure'
const externalTag = 'phase1:external'
const approval = { confirmed: true, approvedBy: 'phase1-reviewer', approvalNote: 'Reviewed the isolated sample' }
const selectors = { variable: 'temperature', time_slice: 1, level: 700, crs: 'EPSG:4326', target_grid: 'native' }
const plane = { ...selectors, shape: [2, 3], values: [[18, 19, 20], [21, 22, 23]] }
const decode = { input_path: 'cube.nc', format: 'netcdf', codec_extension_id: 'phase1-codec', ...selectors }
const measure = { capability_tag: operatorTag, params: { scale: 2 } }
const cpu = { backend: 'L1_BWRAP', image: 'cpu', network: 'none', exitCode: 0 }
const sci = { backend: 'L1_OCI', image: 'gis-oci-sci:v9', network: 'none', exitCode: 0 }
const fixture = name => new URL('./v9-phase1-' + name + '.py', import.meta.url)
const idOf = snapshot => snapshot.manifest.descriptor.snapshot_id
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' })
const summary = version => ({ version, total: 246, cells: 6 })

function objectSchema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

function descriptor(kind, version, image_profile, extension_id, capability) {
  const integer = { type: 'integer' }
  const string = { type: 'string' }
  const integers = { type: 'array', items: integer }
  const axes = { variable: string, time_slice: integer, level: integer, crs: string, target_grid: string }
  const operator = kind === 'operator'
  return {
    kind, version, image_profile, extension_id, capability_tags: [capability],
    created_at: '2026-12-20T00:00:00Z',
    entrypoint: { runtime: 'python', module: 'worker', callable: 'run' },
    schema: operator ? objectSchema({ scale: integer }) : {
      type: 'object', additionalProperties: false,
      properties: axes,
    },
    contract: { output_schema: operator ? objectSchema({ version: string, total: integer, cells: integer })
      : objectSchema({ ...axes, shape: integers, values: { type: 'array', items: integers } }) },
  }
}

const codec = descriptor('codec', '1', 'sci', decode.codec_extension_id, 'netcdf')
const operatorV1 = descriptor('operator', '1', 'cpu', 'phase1-operator', operatorTag)
const operatorV2 = { ...operatorV1, version: '2', image_profile: 'sci' }
const external = { ...operatorV1, extension_id: 'phase1-external', capability_tags: [externalTag] }

async function candidate(root, name, spec, forbiddenImport = false) {
  const source = join(root, name)
  await mkdir(source, { mode: 0o700 })
  const code = await readFile(fixture(spec.kind), 'utf8')
  await writeFile(join(source, 'worker.py'), (forbiddenImport ? 'import subprocess\n' : '') + code)
  if (spec.kind === 'operator') await writeFile(join(source, 'version.txt'), spec.version)
  return source
}

async function removeTree(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700)
    for (const name of await readdir(path)) await removeTree(join(path, name))
  } else {
    await rm(path)
    return
  }
  await rm(path, { recursive: true })
}

async function publicFiles(path, privateMaterials) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) {
      await publicFiles(child, privateMaterials)
      continue
    }
    assert(entry.isFile(), entry.name)
    assert.doesNotMatch(entry.name, /private|signing[-_]?key/iu)
    const bytes = await readFile(child)
    assert(!bytes.includes('PRIVATE KEY'), entry.name)
    for (const material of privateMaterials) assert(!bytes.includes(material), entry.name)
  }
}

async function signedIdentity(directory, key, exported = false) {
  const manifest = await readFile(join(directory, 'manifest.json'))
  const signature = await json(join(directory, 'signature.json'))
  const publicKey = createPublicKey(key.pem)
  assert.equal(publicKey.asymmetricKeyType, 'ed25519')
  assert.equal(signature.algorithm, 'Ed25519')
  assert.equal(signature.key_fingerprint, sha(publicKey.export({ type: 'spki', format: 'der' })))
  assert.equal(signature.key_fingerprint, key.fingerprint)
  assert.equal(signature.manifest_sha256, sha(manifest))
  assert(verify(null, manifest, publicKey, Buffer.from(signature.signature, 'hex')))
  if (exported) {
    assert.deepEqual((await readdir(directory)).sort(), ['manifest.json', 'payload', 'public_key.pem', 'signature.json'])
    assert.equal(await readFile(join(directory, 'public_key.pem'), 'utf8'), key.pem)
  }
  return { snapshot_id: JSON.parse(manifest).descriptor.snapshot_id, manifest_sha256: sha(manifest) }
}

function sandboxEvidence(actual, expected) {
  const { durationMs, readback_verified: _verified, ...rest } = actual
  assert.deepEqual(rest, expected)
  assert(Number.isInteger(durationMs) && durationMs >= 0)
}

function passingTrial(trial, backend, value, filename) {
  assert.equal(trial.passed, true, JSON.stringify(trial))
  assert.equal(trial.executed, true)
  assert.equal(trial.audit.passed, true)
  sandboxEvidence(trial.sandbox, backend)
  assert.equal(trial.readback.verified, true)
  assert.deepEqual(trial.readback.result, { value, files: [filename] })
  assert.deepEqual(trial.readback.outputs.map(record => record.path), [filename, 'result.json'].sort())
  for (const record of trial.readback.outputs) {
    assert(record.size_bytes > 0)
    assert.match(record.sha256, /^[a-f0-9]{64}$/u)
  }
}

async function publishedArtifact(workspace, receipt, identity, backend, path, value) {
  assert.equal(receipt.snapshot_id, identity.snapshot_id)
  assert.equal(receipt.manifest_sha256, identity.manifest_sha256)
  sandboxEvidence(receipt.sandbox, backend)
  assert.equal(receipt.sandbox.readback_verified, true)
  assert.deepEqual(receipt.value, value)
  const bytes = await readFile(join(workspace, path))
  assert.deepEqual(JSON.parse(bytes), value)
  assert.deepEqual(receipt.files, [{ path, size_bytes: bytes.length, sha256: sha(bytes) }])
}

async function workbench(cleanups, root, workspace, extensions) {
  const ctx = await nativeHost({ after: fn => cleanups.push(fn) }, workspace)
  ctx.baseUrl = pathToFileURL(root + '/').href
  ctx.provide('profileContext', { name: 'phase1', dir: root, home: root, cwd: workspace, startedBundles: [], overlays: [] })
  for (const service of [Loader, PluginManager, Llm, AgentRegistry, AgentLoop]) await ctx.plugin(service)
  await ctx.plugin(Activation, {
    schemaVersion: 1, revision: 'phase1', extensions,
    entries: ['gis-plugin-activation', 'gis-io-convert'].map(id =>
      ({ id, binding: null, requires: [], optional: [], readiness: 'not-required' })),
  })
  await ctx.plugin(Convert, {
    workspaceRoot: workspace, extensions, python: '/usr/bin/python3', runtimeManifest: join(root, 'runtime.json'),
    maxFileBytes: 2 ** 20, maxBatchBytes: 2 ** 20, maxOutputBytes: 2 ** 20, maxFeatures: 1000, maxCells: 1000,
    timeoutMs: 60_000,
  })
  await ctx.plugin(Planning, { extensions })
  await ctx.plugin(Policy, { workspaceRoot: workspace })
  const handle = await ctx.agents.create({
    sessionId: 'phase1-workbench', meta: { cwd: workspace }, agentOptions: { provider: 'fixture', model: 'offline' },
  })
  cleanups.push(() => handle.dispose())
  const { agent } = handle
  assert.equal(ctx.get('gisAgentPluginCreation'), undefined)
  assert(ctx.tools.executable(codecTool, agent))
  assert(ctx.tools.executable(operatorTool, agent))
  let callId = 0
  async function call(name, args, refusal) {
    const { results: [{ result }] } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(75_000),
      calls: [{ type: 'tool-call', id: 'phase1-' + ++callId, name, arguments: JSON.stringify(args) }],
    })
    if (refusal) {
      assert.equal(result.isError, true, JSON.stringify(result))
      assert.equal(result.value, undefined)
      assert.match(JSON.stringify(result.content), new RegExp('\\b' + refusal + '\\b', 'u'))
      return
    }
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  return { ctx, agent, call }
}

function draft(prefix) {
  // Extension tools declare no input ports. The operator reads the codec's approved workspace output path.
  return {
    schemaVersion: 'gis-workflow.v2', workflowId: 'phase1-' + prefix, revision: 1, name: 'Decode and measure',
    assetSnapshotDigest: 'none',
    budget: { maxNodes: 2, maxWallClockSec: 120, maxCpuThreads: 1, maxRamMiB: 2048, allowGpu: false, maxFanOutItems: 1 },
    nodes: [
      { kind: 'tool', nodeId: 'a-decode', toolName: codecTool, params: { ...decode, output_dir: prefix + '-plane' } },
      { kind: 'tool', nodeId: 'b-measure', toolName: operatorTool, params: {
        ...measure, inputs: { 'plane.json': prefix + '-plane/plane.json' }, output_dir: prefix + '-summary',
      } },
    ],
    edges: [],
  }
}

test('Phase 1 closes the offline extension lifecycle', { timeout: 450_000 }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gis-phase1-'))
  const scratch = join(root, 'tmp')
  const workspace = join(root, 'work')
  const target = { storeRoot: join(root, 'store'), keyDirectory: join(root, 'keys') }
  const extensions = { storeRoot: target.storeRoot, publicKeyPath: join(root, 'public.pem') }
  const snapshots = join(target.storeRoot, 'snapshots')
  const activeFile = join(target.storeRoot, 'active.json')
  const cleanup = []
  const env = { TMPDIR: scratch, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: undefined }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  t.after(async () => {
    const errors = []
    try {
      for (const dispose of cleanup.reverse()) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      assert.deepEqual((await readdir(scratch)).filter(name => name.startsWith('.stage-')), [])
      assert.deepEqual((await readdir(workspace)).filter(name => name.startsWith('.gis-')), [])
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await removeTree(root)
    }
    await absent(root)
    if (errors.length) throw new AggregateError(errors, 'Could not dispose the workbench')
  })
  await mkdir(scratch, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(snapshots, { recursive: true, mode: 0o700 })
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  // A failed prerequisite already fails its subtest and stops dependent scenarios.
  async function scenario(name, run) {
    let completed = false
    await t.test(name, async st => {
      await run(st)
      completed = true
    })
    return completed
  }

  if (!await scenario('sci v9 isolates networking, blocks pickle and executes the scientific stack', async st => {
    const output = await withSandbox({
      root: workspace, worker: fileURLToPath(fixture('science')), image: 'sci', inputs: [],
      inputBytes: 1024, outputBytes: 2 ** 20, stdoutBytes: 8192,
      governance: { cpuThreads: 1, gdalCacheMiB: 16 },
    }, AbortSignal.timeout(60_000), async job => {
      const run = await job.run({})
      await job.readback()
      const png = await readFile(join(job.output, 'science.png'))
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      const cube = await readFile(join(job.output, 'cube.nc'))
      assert.equal(cube.subarray(0, 3).toString(), 'CDF')
      assert.equal(run.outputs['cube.nc'].sha256, sha(cube))
      await copyFile(join(job.output, 'cube.nc'), join(workspace, 'cube.nc'))
      return JSON.parse(run.stdout)
    })
    const { versions, ...security } = output
    assert.deepEqual(security, { interfaces: ['lo'], outbound: 'ENETUNREACH', pickle: 'DESERIALIZATION_DENIED' })
    assert.deepEqual(Object.keys(versions).sort(), [
      'dask', 'geopandas', 'lightgbm', 'matplotlib', 'scikit-learn', 'statsmodels', 'xarray', 'xgboost',
    ])
    for (const value of Object.values(versions)) assert.match(value, /^\d+\./u)
    st.diagnostic(JSON.stringify(output))
  })) return

  const key = await initializeExtensionSigningKey(target.keyDirectory, target.storeRoot)
  const privatePath = join(target.keyDirectory, 'ed25519-private.pem')
  const privateMaterials = [await readFile(privatePath)]
  await writeFile(extensions.publicKeyPath, key.pem, { mode: 0o600, flag: 'wx' })
  const store = new ExtensionSnapshotStore(target.storeRoot, key.pem)
  const codecSample = { params: selectors, inputs: { 'cube.nc': await readFile(join(workspace, 'cube.nc')) } }
  const operatorSample = { params: measure.params, inputs: { 'plane.json': JSON.stringify(plane) } }

  async function release(source, spec, sample, backend, value, filename, st) {
    const trial = await runExtensionTrial({ source, descriptor: spec, ...sample })
    passingTrial(trial, backend, value, filename)
    const { payload_sha256 } = await inspectExtensionPayload(source)
    assert(verifyTrialReceipt(trial, spec, payload_sha256))
    const { snapshot, selection, publicKey } = await confirmAndMountExtension({
      ...target, source, descriptor: spec, trial, approval,
    })
    assert.deepEqual(publicKey, key)
    assert.equal(snapshot.manifest.descriptor.approval.review_digest, trial.trial_digest)
    assert.equal(selection.enabled, true)
    const identity = await signedIdentity(snapshot.snapshotDirectory, key)
    assert.equal(identity.snapshot_id, idOf(snapshot))
    assert.deepEqual((await json(activeFile)).extensions[spec.extension_id], selection)
    await publicFiles(snapshots, privateMaterials)
    st.diagnostic(spec.extension_id + ' v' + spec.version + ' ' + backend.backend + ' trial ' + trial.sandbox.durationMs + ' ms')
    return { snapshot, identity }
  }

  let decoder
  let first
  if (!await scenario('Creation Mode denies a forbidden import and signs two passing offline releases', async st => {
    assert.equal((await lstat(target.keyDirectory)).mode & 0o777, 0o700)
    assert.equal((await lstat(privatePath)).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(target.keyDirectory), ['ed25519-private.pem'])
    await absent(activeFile)
    const malicious = await candidate(root, 'malicious', operatorV1, true)
    const trial = await runExtensionTrial({ source: malicious, descriptor: operatorV1, ...operatorSample })
    assert.equal(trial.executed, false)
    assert.equal(trial.passed, false)
    assert.deepEqual(trial.error, { phase: 'audit', code: 'AUDIT_REQUIRED' })
    assert.equal(trial.audit.passed, false)
    assert(trial.audit.findings.some(({ rule, file, line }) => rule === 'PROCESS' && file === 'worker.py' && line === 1))
    await absent(activeFile)
    assert.deepEqual(await readdir(snapshots), [])

    decoder = await release(await candidate(root, 'codec', codec), codec, codecSample, sci, plane, 'plane.json', st)
    first = await release(await candidate(root, 'operator-v1', operatorV1), operatorV1, operatorSample,
      cpu, summary('1'), 'summary.json', st)
  })) return

  let host
  const directMeasure = { ...measure, inputs: { 'plane.json': 'direct-plane/plane.json' } }
  if (!await scenario('normal Cordis workbench decodes and discovers the approved operator', async () => {
    host = await workbench(cleanup, root, workspace, extensions)
    const { ctx, call } = host
    const decodeArgs = { ...decode, output_dir: 'direct-plane' }
    const { level: _level, ...ambiguous } = decodeArgs
    await call(codecTool, ambiguous, 'AMBIGUOUS_FORMAT_REQUEST')
    await absent(join(workspace, 'direct-plane'))
    const result = await call(codecTool, decodeArgs)
    assert.equal(result.format, 'netcdf')
    assert.equal(result.extension_id, codec.extension_id)
    await publishedArtifact(workspace, result, decoder.identity, sci, 'direct-plane/plane.json', plane)
    const directory = join(workspace, 'direct-plane')
    const published = await json(join(directory, 'result.json'))
    assert.deepEqual(published, { value: plane, files: ['plane.json'] })
    assert.deepEqual((await readdir(directory)).sort(), ['plane.json', 'result.json'])
    const inode = (await lstat(directory)).ino
    await call(codecTool, decodeArgs, 'OUTPUT_EXISTS')
    assert.equal((await lstat(directory)).ino, inode)
    await publishedArtifact(workspace, result, decoder.identity, sci, 'direct-plane/plane.json', plane)

    const approved = await ctx.gisPluginActivation.listApprovedExtensions({ kind: 'operator', capability: operatorTag })
    assert.equal(approved.length, 1)
    const [selected] = approved
    assert.equal(selected.extension_id, operatorV1.extension_id)
    assert.equal(selected.version, '1')
    assert.deepEqual(selected.capability_tags, [operatorTag])
    assert.equal(selected.snapshot_id, first.identity.snapshot_id)
    assert.equal(selected.manifest_sha256, first.identity.manifest_sha256)
    const observed = await call(operatorTool, { ...directMeasure, output_dir: 'direct-v1' })
    assert.equal(observed.extension_id, operatorV1.extension_id)
    await publishedArtifact(workspace, observed, first.identity, cpu, 'direct-v1/summary.json', summary('1'))
  })) return

  if (!await scenario('Workflow V2 executes and resumes frozen v1 while direct workbench calls run v2', async st => {
    const { ctx, agent, call } = host
    const planning = ctx.gisAgentPlanning
    const path = join(root, 'workflow.sqlite')
    const dispatch = planning.executeWorkflowNode.bind(planning)
    let runner
    let pauseId
    const observed = new Map()
    function open() {
      return new GisWorkflowRunner(path, agent, async (owner, request, signal) => {
        if (request.runId === pauseId && request.nodeId === 'a-decode') {
          runner.pauseRun(pauseId, runner.getRunSnapshot(pauseId).fence)
        }
        const result = await dispatch(owner, request, signal)
        const calls = observed.get(request.runId) ?? []
        calls.push(result.value)
        observed.set(request.runId, calls)
        return result
      }, extensions)
    }
    runner = open()
    try {
      function approve(prefix) {
        const workflow = draft(prefix)
        const compiled = compileGisWorkflowV2(workflow, { extensions })
        assert.deepEqual(compiled.order, ['a-decode', 'b-measure'])
        const id = runner.createRun(workflow, agent.session.id)
        const proposed = runner.getRunSnapshot(id)
        assert.deepEqual(proposed.run.workflow, compiled.workflow)
        for (const [node, { identity }] of [[compiled.workflow.nodes[0], decoder], [compiled.workflow.nodes[1], first]]) {
          assert.equal(node.extensionBinding.snapshot_id, identity.snapshot_id)
          assert.equal(node.extensionBinding.manifest_sha256, identity.manifest_sha256)
          assert.equal(node.params.snapshot_id, identity.snapshot_id)
          assert.equal(node.params.expected_manifest_sha256, identity.manifest_sha256)
        }
        runner.approveRun(id, { ...compiled.approvalDigests, ...proposed.fence, approvedBy: approval.approvedBy })
        assert(runner.getRunSnapshot(id).run.approvalId)
        return { id, fence: runner.acquireLease(id, 'phase1-owner', proposed.fence) }
      }
      const continuously = approve('continuous')
      const interrupted = approve('interrupted')
      const tampered = approve('tampered')
      pauseId = interrupted.id
      const second = await release(await candidate(root, 'operator-v2', operatorV2), operatorV2, operatorSample,
        sci, summary('2'), 'summary.json', st)
      assert.notEqual(second.identity.snapshot_id, first.identity.snapshot_id)
      const active = (await json(activeFile)).extensions[operatorV2.extension_id]
      assert.equal(active.snapshot_id, second.identity.snapshot_id)
      assert.deepEqual(active.previous_snapshot_ids, [first.identity.snapshot_id])
      const live = await call(operatorTool, { ...directMeasure, output_dir: 'direct-v2' })
      await publishedArtifact(workspace, live, second.identity, sci, 'direct-v2/summary.json', summary('2'))
      await call(operatorTool, {
        ...directMeasure, snapshot_id: first.identity.snapshot_id, expected_manifest_sha256: second.identity.manifest_sha256,
        output_dir: 'digest-rejected',
      }, 'EXTENSION_MANIFEST_MISMATCH')
      await absent(join(workspace, 'digest-rejected'))
      const wrongManifest = runner.getRunSnapshot(continuously.id).run.workflow
      wrongManifest.nodes[1].params.expected_manifest_sha256 = second.identity.manifest_sha256
      assert.throws(() => compileGisWorkflowV2(wrongManifest, { extensions, requireFrozenExtensions: true }),
        { code: 'EXTENSION_MANIFEST_MISMATCH' })

      async function completed(run, prefix) {
        assert.equal(run.run.state, 'completed')
        assert.deepEqual(run.nodes.map(node => [node.state, node.verified, node.attempt]),
          [['completed', true, 1], ['completed', true, 1]])
        assert(run.artifacts.some(row => row.nodeId === 'a-decode' && row.publicationState === 'published'))
        assert(run.artifacts.some(row => row.nodeId === 'b-measure' && row.publicationState === 'published'))
        const calls = observed.get(run.run.runId)
        assert.equal(calls.length, 2)
        const [decodeReceipt, measureReceipt] = calls
        await publishedArtifact(workspace, decodeReceipt, decoder.identity, sci, prefix + '-plane/plane.json', plane)
        await publishedArtifact(workspace, measureReceipt, first.identity, cpu, prefix + '-summary/summary.json', summary('1'))
      }
      await completed(await runner.startRun(continuously.id, continuously.fence), 'continuous')
      const paused = await runner.startRun(interrupted.id, interrupted.fence)
      assert.equal(paused.run.state, 'paused')
      assert.deepEqual(paused.nodes.map(node => node.state), ['completed', 'pending'])
      await absent(join(workspace, 'interrupted-summary'))
      runner.close()
      runner = undefined
      runner = open()
      const resumedFence = runner.acquireLease(interrupted.id, 'reopened-owner', paused.fence)
      await completed(await runner.resumeRun(interrupted.id, resumedFence), 'interrupted')

      const worker = join(first.snapshot.payloadDirectory, 'worker.py')
      const original = await readFile(worker)
      const mode = (await lstat(worker)).mode & 0o777
      await chmod(worker, 0o600)
      try {
        await writeFile(worker, Buffer.concat([original, Buffer.from('\n# changed after approval\n')]))
        await assert.rejects(runner.resumeRun(tampered.id, tampered.fence), { code: 'APPROVAL_DIGEST_MISMATCH' })
        const refused = runner.getRunSnapshot(tampered.id)
        assert.equal(refused.run.approvalId, null)
        assert(refused.nodes.every(node => node.attempt === 0))
        assert(!observed.has(tampered.id))
        await call(operatorTool, { ...directMeasure, snapshot_id: first.identity.snapshot_id,
          expected_manifest_sha256: first.identity.manifest_sha256,
          output_dir: 'tamper-rejected',
        }, 'EXTENSION_SNAPSHOT_INVALID')
        await absent(join(workspace, 'tamper-rejected'))
      } finally {
        await writeFile(worker, original)
        await chmod(worker, mode)
      }
    } finally {
      runner?.close()
    }
  })) return

  if (!await scenario('rollback, disable and uninstall take effect in the same workbench', async () => {
    const { call, ctx } = host
    const id = operatorV1.extension_id
    assert.equal((await store.rollback(id)).snapshot_id, first.identity.snapshot_id)
    assert.equal((await json(activeFile)).extensions[id].snapshot_id, first.identity.snapshot_id)
    const rollback = await call(operatorTool, { ...directMeasure, output_dir: 'rollback-v1' })
    await publishedArtifact(workspace, rollback, first.identity, cpu, 'rollback-v1/summary.json', summary('1'))
    assert.equal((await store.setEnabled(id, false)).enabled, false)
    assert.equal((await json(activeFile)).extensions[id].enabled, false)
    await call(operatorTool, { ...directMeasure, output_dir: 'disabled' }, 'EXTENSION_NOT_ACTIVE')
    await absent(join(workspace, 'disabled'))
    assert.equal(await store.uninstall(id), true)
    assert(!Object.hasOwn((await json(activeFile)).extensions, id))
    const { capability_tag: _tag, ...byId } = directMeasure
    await call(operatorTool, { ...byId, extension_id: id, output_dir: 'uninstalled' }, 'EXTENSION_NOT_ACTIVE')
    await absent(join(workspace, 'uninstalled'))
    assert.deepEqual(await ctx.gisPluginActivation.listApprovedExtensions({ kind: 'operator' }), [])
  })) return

  await scenario('signed foreign bundles face a fresh trial and explicit confirmation before local re-signing', async st => {
    const localExport = await exportExtensionBundle({
      storeRoot: target.storeRoot, pinnedPublicKeyPem: key.pem, snapshotId: first.identity.snapshot_id,
      destination: join(root, 'local-export'),
    })
    assert.deepEqual(await signedIdentity(localExport, key, true), first.identity)
    const foreignRoot = join(root, 'foreign-store')
    const foreignKeys = join(root, 'foreign-keys')
    const foreignKey = await initializeExtensionSigningKey(foreignKeys, foreignRoot)
    assert.notEqual(foreignKey.fingerprint, key.fingerprint)
    privateMaterials.push(await readFile(join(foreignKeys, 'ed25519-private.pem')))
    const foreignStore = new ExtensionSnapshotStore(foreignRoot, foreignKey.pem)
    async function foreignBundle(name, forbiddenImport) {
      const source = await candidate(root, name + '-source', external, forbiddenImport)
      const { payload_sha256 } = await inspectExtensionPayload(source)
      // The external signer can sign audited or unaudited source. The importer makes its own decision.
      const snapshot = await foreignStore.publishSnapshot({ ...external, approval: {
        approved_by: 'foreign-reviewer', approved_at: external.created_at, payload_sha256, review_digest: sha(name),
      } }, source, foreignKeys)
      const bundleDirectory = await exportExtensionBundle({
        storeRoot: foreignRoot, pinnedPublicKeyPem: foreignKey.pem, snapshotId: idOf(snapshot), destination: join(root, name),
      })
      const bundleIdentity = { ...await signedIdentity(bundleDirectory, foreignKey, true), key_fingerprint: foreignKey.fingerprint }
      await publicFiles(bundleDirectory, privateMaterials)
      return { bundleDirectory, bundleIdentity }
    }
    await publicFiles(localExport, privateMaterials)
    const activeBefore = await readFile(activeFile)
    const snapshotsBefore = (await readdir(snapshots)).sort()
    async function stillInactive() {
      assert.deepEqual(await readFile(activeFile), activeBefore)
      assert.deepEqual((await readdir(snapshots)).sort(), snapshotsBefore)
    }
    const bad = await foreignBundle('foreign-rejected', true)
    const request = { ...target, trial: operatorSample }
    await assert.rejects(importExternalExtensionBundle({
      ...request, bundleDirectory: bad.bundleDirectory,
      requestApproval: async () => assert.fail('Audit failure reached human review'),
    }), { code: 'TRIAL_REJECTED', cause: { phase: 'audit', code: 'AUDIT_REQUIRED' } })
    await stillInactive()
    const good = await foreignBundle('foreign-approved', false)
    const reviewed = []
    async function review(evidence, decision) {
      await stillInactive()
      assert.deepEqual(evidence.descriptor, external)
      assert.deepEqual(evidence.bundleIdentity, good.bundleIdentity)
      passingTrial(evidence.trial, cpu, summary('1'), 'summary.json')
      reviewed.push(evidence.trial)
      return { ...approval, confirmed: decision }
    }
    const importRequest = { ...request, bundleDirectory: good.bundleDirectory }
    await assert.rejects(importExternalExtensionBundle({
      ...importRequest, requestApproval: evidence => review(evidence, false),
    }), { code: 'APPROVAL_REQUIRED' })
    await stillInactive()
    const imported = await importExternalExtensionBundle({
      ...importRequest, requestApproval: evidence => review(evidence, true),
    })
    assert.equal(reviewed.length, 2)
    assert.notEqual(reviewed[0], reviewed[1])
    const identity = await signedIdentity(imported.snapshot.snapshotDirectory, key)
    assert.notEqual(identity.snapshot_id, good.bundleIdentity.snapshot_id)
    assert.deepEqual(imported.publicKey, key)
    const importedApproval = imported.snapshot.manifest.descriptor.approval
    assert.deepEqual(importedApproval.external_bundle, good.bundleIdentity)
    assert.equal(importedApproval.review_digest, reviewed[1].trial_digest)
    assert.equal(importedApproval.approved_by, approval.approvedBy)
    assert.equal((await json(activeFile)).extensions[external.extension_id].snapshot_id, identity.snapshot_id)
    await assert.rejects(new ExtensionSnapshotStore(target.storeRoot, foreignKey.pem).verifySnapshot(identity.snapshot_id),
      { code: 'SIGNATURE_INVALID' })
    await publicFiles(snapshots, privateMaterials)
    assert((await readFile(privatePath)).equals(privateMaterials[0]), 'The local signing key changed')

    const result = await host.call(operatorTool, { ...directMeasure, capability_tag: externalTag, output_dir: 'imported' })
    assert.equal(result.extension_id, external.extension_id)
    await publishedArtifact(workspace, result, identity, cpu, 'imported/summary.json', summary('1'))
    st.diagnostic('Foreign import trials ' + reviewed.map(trial => trial.sandbox.durationMs + ' ms').join(', '))
  })
})
