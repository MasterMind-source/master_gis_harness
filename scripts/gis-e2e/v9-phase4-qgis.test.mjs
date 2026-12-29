/** Phase 4 acceptance with native Processing, signed assets and an offscreen Studio. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import WorkspaceFiles from '@deepseek-ai/dsh-api-workspace-files'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import {
  ExtensionSnapshotStore, RevocationStore, extensionRevocationPath, initializeExtensionSigningKey, inspectExtensionPayload,
} from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import { extractVerifiedFacts } from '@deepseek-ai/dsh-gis-agent-planning'
import { AssetRegistry } from '@deepseek-ai/dsh-gis-asset-registry'
import GisDataPreview from '@deepseek-ai/dsh-gis-data-preview'
import * as Processing from '@deepseek-ai/dsh-gis-ext-qgis-processing'
import * as Production from '@deepseek-ai/dsh-gis-map-production'
import * as Studio from '@deepseek-ai/dsh-gis-qgis-studio'
import * as LayoutBridge from '@deepseek-ai/dsh-gis-qgis-studio/layout-bridge'
import Llm from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { cartographyFacts } from '../../packages/gis/plugin-catalog/src/cartography-facts.ts'
import { receiptHash } from '../../packages/schedule/schedule/src/workflow-receipts.ts'
import { GisWorkflowRunner } from '../../packages/schedule/schedule/src/workflow-runner.ts'
import { GisWorkflowStore } from '../../packages/schedule/schedule/src/workflow-store.ts'
import * as DesktopStudio from '../../packages/gis/qgis-studio/src/index.ts'
import { resolveModeA } from '../../packages/gis/qgis-studio/src/mode-a-probe.ts'
import { nativeHost, toolCaller } from '../gis-data-contracts/native-host.mjs'
import { ticketTtlMs, verifyModeADesktop } from './verify-mode-a.mjs'

const python = '/usr/bin/python3'
const executable = '/usr/bin/qgis_process'
const backendVersion = '3.44.12-Solothurn'
const mib = 2 ** 20
const processingTool = 'gis_ext_qgis_processing.run'
const projectA = 'project-a.qgz'
const projectB = 'project-b.qgz'
const fixtures = fileURLToPath(new URL('./v9-phase4-fixtures.py', import.meta.url))
const hydroFixture = fileURLToPath(new URL(
  '../../packages/gis/ext-qgis-processing/tests/hydrology-fixture.py', import.meta.url))
const library = fileURLToPath(new URL('../../lib/qgis/', import.meta.url))
const phases = channel('dsh.gis.coldstart')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' })
const view = { width: 288, height: 288, extent: [9, 19, 11, 21] }

async function unsealDirectories(path) {
  await chmod(path, 0o700)
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await unsealDirectories(join(path, entry.name))
  }
}

async function isolated(t, mode = 'L1_BWRAP') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gis-qgis-e2e-'))
  const workspace = join(root, 'work')
  const scratch = join(root, 'scratch')
  const env = {
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    NARB_NATIVE_CACHE_DIR: join(root, 'native-cache'),
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'),
    GIS_SANDBOX_MODE: mode,
  }
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]])
  const cleanups = []
  const owner = { after: fn => cleanups.push(fn) }
  t.after(async () => {
    const errors = []
    try {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      assert.deepEqual(await readdir(scratch), [], 'Private worker directories should be released')
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await unsealDirectories(root)
      await rm(root, { recursive: true })
    }
    if (errors.length) throw new AggregateError(errors, 'Could not dispose the QGIS test host')
  })
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(scratch, { mode: 0o700 })
  Object.assign(process.env, env)
  const ctx = await nativeHost(owner, workspace)
  return { root, workspace, scratch, ctx }
}

function runPython({ root, workspace, scratch }, script, ...args) {
  return execFileSync(python, ['-I', '-B', script, ...args], {
    cwd: workspace, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
    env: {
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: root, TMPDIR: scratch, QT_QPA_PLATFORM: 'offscreen', PROJ_NETWORK: 'OFF',
      XDG_RUNTIME_DIR: scratch, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root,
      QGIS_CUSTOM_CONFIG_PATH: join(root, 'profile'), GDAL_PAM_ENABLED: 'NO', OPENBLAS_NUM_THREADS: '1',
    },
  }).trim()
}

async function processing(scope, extensions = {}) {
  const { ctx, workspace } = scope
  await ctx.plugin(Processing, {
    workspaceRoot: workspace, python, executable, backendVersion, executableSha256: sha256(await readFile(executable)),
    ...extensions,
  })
  const call = toolCaller(ctx, workspace, 'processing')
  return (args, refusal) => call(processingTool, args, refusal)
}

async function observeSandbox(probe) {
  const entries = []
  const observe = entry => entries.push(entry)
  phases.subscribe(observe)
  try {
    const value = await probe()
    return { value, entries }
  } finally {
    phases.unsubscribe(observe)
  }
}

async function artifact(path, { sha256: digest, sizeBytes }) {
  const bytes = await readFile(path)
  assert(bytes.length > 0, path)
  assert.equal(bytes.length, sizeBytes, path)
  assert.equal(sha256(bytes), digest, path)
  return bytes
}

function png(bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0)
  return bytes
}

function outputMetadata(receipt, observed, keys) {
  for (const key of keys) assert.equal(receipt[key], observed[key], key)
  assert.equal(observed.epsg, '3857')
  assert.match(receipt.crs, /3857/u)
}

test('native Processing publishes vector, raster and cartography recipes plus a complete watershed', {
  timeout: 65_000,
}, async t => {
  const scope = await isolated(t)
  const { workspace } = scope
  runPython(scope, fixtures, 'parcels')
  const dem = 'dem.tif'
  runPython(scope, hydroFixture, 'create', join(workspace, dem))
  const demBefore = await readFile(join(workspace, dem))
  const invoke = await processing(scope)
  const run = (args, refusal) => invoke({ assetSnapshotDigest: Processing.extendedAssetSnapshotDigest, ...args }, refusal)
  const parcels = { input: 'parcels.gpkg', layer: 'parcels' }
  const recipes = [
    { ...parcels, algorithmId: 'native:extractbyexpression', output: 'extracted.gpkg', parameters: { EXPRESSION: '"score" = 1' } },
    { algorithmId: 'native:rastersampling', input: dem, overlay: parcels.input, overlayLayer: 'samples', output: 'sampled.gpkg' },
    { ...parcels, algorithmId: 'native:creategrid', output: 'grid.gpkg', parameters: { HSPACING: 50, VSPACING: 50 } },
    { ...parcels, layer: 'samples', algorithmId: 'qgis:heatmapkerneldensityestimation', output: 'density.tif',
      parameters: { RADIUS: 20, PIXEL_SIZE: 10 } },
  ]
  const outputs = {}
  for (const args of recipes) {
    const result = await run(args)
    assert.equal(result.algorithmId, args.algorithmId)
    assert.equal(result.backend.version, backendVersion)
    assert.equal(result.qc.status, 'PASS')
    await artifact(join(workspace, args.output), result.output)
    outputs[args.output] = result.output
  }
  const data = JSON.parse(runPython(scope, fixtures, 'inspect', ...Object.keys(outputs)))
  for (const name of ['extracted.gpkg', 'sampled.gpkg', 'grid.gpkg']) {
    outputMetadata(outputs[name], data[name], ['layer', 'featureCount'])
  }
  assert.deepEqual(data['extracted.gpkg'].attributes, [{ score: 1 }])
  assert.equal(data['extracted.gpkg'].geometryType, 'Polygon')
  assert.deepEqual(data['sampled.gpkg'].points, [[15, 15], [55, 55]])
  assert.equal(data['sampled.gpkg'].featureCount, 2)
  assert(data['sampled.gpkg'].attributes.every(row => Number.isFinite(row.SAMPLE_1)))
  assert.equal(data['grid.gpkg'].featureCount, 4)
  assert.match(data['grid.gpkg'].geometryType, /Polygon/u)
  outputMetadata(outputs['density.tif'], data['density.tif'], ['width', 'height', 'bandCount'])
  assert.equal(data['density.tif'].bandCount, 1)
  assert(data['density.tif'].maximum > 0)

  const args = { algorithmId: 'hydro:watershed_bundle', input: dem, output: 'drainage', parameters: { STREAM_THRESHOLD: 3 } }
  const destination = join(workspace, args.output)
  const privateDuringWork = []
  const observe = ({ phase, mode }) => {
    if (phase === 'worker_execute') privateDuringWork.push({ mode, visible: existsSync(destination) })
  }
  phases.subscribe(observe)
  let bundle
  try {
    bundle = await run(args)
  } finally {
    phases.unsubscribe(observe)
  }
  assert.deepEqual(privateDuringWork, [{ mode: 'L1_BWRAP', visible: false }])
  assert.equal(bundle.qc.status, 'PASS')
  assert.equal(bundle.output.mode, 'directory')
  const expected = ['basins.tif', 'filled_dem.tif', 'flow_acc.tif', 'flow_dir.tif', 'hydro_summary.json', 'streams.gpkg']
  assert.deepEqual((await readdir(destination)).sort(), expected)
  assert.deepEqual(bundle.output.files.map(file => file.relative_path).sort(), expected)
  assert.equal(bundle.output.sizeBytes, bundle.output.files.reduce((sum, file) => sum + file.bytes, 0))
  const inspectPaths = expected.filter(name => name.endsWith('.tif') || name.endsWith('.gpkg'))
  const products = JSON.parse(runPython(scope, fixtures, 'inspect', ...inspectPaths.map(name => join('drainage', name))))
  const summary = JSON.parse(runPython(scope, hydroFixture, 'inspect', destination))
  assert.equal(summary.valid_cell_count, 48)
  assert(summary.stream_count > 0 && summary.basin_count > 0)

  async function verifyBundle() {
    for (const file of bundle.output.files) {
      const { relative_path: name, readback } = file
      await artifact(join(destination, name), { sha256: file.sha256, sizeBytes: file.bytes })
      assert.equal(file.format, name.split('.').at(-1))
      const observed = products[join('drainage', name)]
      if (file.format === 'json') {
        assert.deepEqual(readback, summary)
      } else if (file.format === 'gpkg') {
        outputMetadata(readback, observed, ['layer', 'featureCount', 'geometryType'])
        assert.equal(observed.featureCount, summary.stream_count)
      } else {
        outputMetadata(readback, observed, ['width', 'height', 'bandCount', 'validCellCount', 'minimum', 'maximum', 'mean'])
        assert.deepEqual(observed.grid, [0, 10, 0, 70, 0, -10])
        assert.equal(observed.validCellCount, 48)
      }
    }
  }
  await verifyBundle()
  await run(args, /OUTPUT_EXISTS/u)
  await verifyBundle()
  assert.deepEqual(await readFile(join(workspace, dem)), demBefore)
  t.diagnostic(`QGIS ${backendVersion}: ${recipes.length} recipes, ${expected.length} verified watershed files`)
})

test('signed Processing Python and model snapshots run in offline OCI and refuse unsafe bytes', {
  timeout: 65_000,
}, async t => {
  const scope = await isolated(t, 'L1_OCI')
  const { root, workspace } = scope
  runPython(scope, fixtures, 'parcels')
  const storeRoot = join(root, 'extensions')
  const keys = join(root, 'keys')
  const publicKeyPath = join(root, 'public.pem')
  const revocationPublicKeyPath = join(root, 'revocation.pem')
  const { pem, trustDomain } = await initializeExtensionSigningKey(keys, storeRoot)
  const publicKey = createPublicKey(pem)
  assert.equal(publicKey.asymmetricKeyType, 'ed25519')
  await writeFile(publicKeyPath, pem, { mode: 0o600, flag: 'wx' })
  const authority = generateKeyPairSync('ed25519')
  await writeFile(revocationPublicKeyPath, authority.publicKey.export({ type: 'spki', format: 'pem' }))
  const revocationPath = extensionRevocationPath(storeRoot)
  RevocationStore.initialize(revocationPath, authority.publicKey)
  const revocations = RevocationStore.open(revocationPath, authority.publicKey)
  const store = new ExtensionSnapshotStore(storeRoot, pem, { trustDomain, revocations })
  const invoke = await processing(scope, { extensionStoreRoot: storeRoot, extensionPublicKeyPath: publicKeyPath,
    extensionTrustDomain: trustDomain, extensionRevocationPublicKeyPath: revocationPublicKeyPath })

  async function publish(kind, name = kind, prefix = '') {
    const source = join(root, name)
    const example = join(library, 'parcel-' + kind)
    const descriptor = await json(join(example, 'descriptor.json'))
    await cp(join(example, 'payload'), source, { recursive: true })
    const path = join(source, descriptor.contract.artifact)
    const bytes = Buffer.concat([Buffer.from(prefix), await readFile(path)])
    if (prefix) await writeFile(path, bytes)
    const { payload_sha256 } = await inspectExtensionPayload(source)
    const approval = { approved_by: 'qgis-test', approved_at: descriptor.created_at, review_digest: sha256(bytes), payload_sha256 }
    const snapshot = await store.publishSnapshot({ ...descriptor, approval }, source, keys)
    const { snapshot_id, extension_id } = snapshot.manifest.descriptor
    assert.equal(snapshot.manifest.descriptor.trustDomain, trustDomain)
    const manifest = await readFile(join(snapshot.snapshotDirectory, 'manifest.json'))
    const signature = await json(join(snapshot.snapshotDirectory, 'signature.json'))
    assert.equal(signature.algorithm, 'Ed25519')
    assert.equal(signature.manifest_sha256, sha256(manifest))
    assert(verify(null, manifest, publicKey, Buffer.from(signature.signature, 'hex')))
    assert.equal((await store.activate(extension_id, snapshot_id)).enabled, true)
    const args = {
      extension_id, snapshot_id, algorithmId: descriptor.contract.kind, input: 'parcels.gpkg', layer: 'parcels',
      output: name + '.gpkg', ...(kind === 'script' && { parameters: { DISTANCE: 10 } }),
    }
    return { snapshot, args, manifestDigest: sha256(manifest), artifactDigest: sha256(bytes) }
  }

  const script = await publish('script')
  const model = await publish('model')
  for (const [kind, { args, manifestDigest, artifactDigest }] of Object.entries({ script, model })) {
    const { value: receipt, entries } = await observeSandbox(() => invoke(args))
    assert.deepEqual(entries.filter(entry => entry.phase === 'worker_execute').map(entry => entry.mode), ['L1_OCI'])
    assert.equal(receipt.extension_id, args.extension_id)
    assert.equal(receipt.snapshot_id, args.snapshot_id)
    assert.equal(receipt.manifest_sha256, manifestDigest)
    assert.equal(receipt.artifact_kind, args.algorithmId)
    assert.equal(receipt.artifact_sha256, artifactDigest)
    assert.equal(receipt.qc.status, 'PASS')
    assert(receipt.qc.checks.includes('file_readback'))
    await artifact(join(workspace, args.output), receipt.output)
    const { [args.output]: data } = JSON.parse(runPython(scope, fixtures, 'inspect', args.output))
    outputMetadata(receipt.output, data, ['layer', 'featureCount', 'geometryType'])
    assert.equal(data.featureCount, 2)
    if (kind === 'model') {
      assert.deepEqual(data.points, [[35, 35], [90, 90]])
    } else {
      assert.equal(data.geometryType, 'Polygon')
      assert.deepEqual(data.envelopes.map(entry => Math.round(entry[0] * 100) / 100), [-2.82, 57.74])
    }
  }

  const marker = join(workspace, 'unsafe-ran')
  const forbidden = `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("executed")\n`
  async function refused(args, code) {
    const rejection = { ...args, output: 'refused.gpkg' }
    const { entries } = await observeSandbox(() => invoke(rejection, code))
    assert.deepEqual(entries, [], 'Refusal must precede sandbox admission')
    await absent(join(workspace, rejection.output))
    await absent(marker)
  }
  const signaturePath = join(script.snapshot.snapshotDirectory, 'signature.json')
  const signature = await readFile(signaturePath)
  await chmod(script.snapshot.snapshotDirectory, 0o700)
  await unlink(signaturePath)
  await refused(script.args, /EXTENSION_SNAPSHOT_INVALID/u)
  await writeFile(signaturePath, signature, { mode: 0o400, flag: 'wx' })
  await chmod(script.snapshot.snapshotDirectory, 0o500)

  const unsafe = await publish('script', 'unsafe', forbidden)
  await refused(unsafe.args, /EXTENSION_AUDIT_FAILED/u)
  await store.rollback(script.args.extension_id)
  const zones = join(script.snapshot.payloadDirectory, 'zones.py')
  await chmod(zones, 0o600)
  await writeFile(zones, forbidden + await readFile(zones, 'utf8'))
  await refused(script.args, /EXTENSION_SNAPSHOT_INVALID/u)
  revocations.revoke({ by: 'snapshotId', value: model.args.snapshot_id, trustDomain }, authority.privateKey)
  await refused(model.args, /EXTENSION_REVOKED/u)
  assert.deepEqual((await readdir(workspace)).sort(), ['model.gpkg', 'parcels.gpkg', 'script.gpkg'])
  t.diagnostic('Two Ed25519 snapshots completed OCI compute and independent readback. Four refusals preceded sandbox admission.')
})

async function checkCartographyCheckpoint({ root, workspace }, params, value) {
  const { tool: toolName, sessionId, callId, manifest } = value
  const card = cartographyFacts(value, toolName)
  assert.deepEqual(card.verifiedFacts, value.verifiedFacts)
  assert.equal(card.deliveryCard, value.deliveryCard)
  const evidence = extractVerifiedFacts({ value }, { toolName, sessionId, callId })
  assert.ok(evidence.verified)
  const path = join(root, 'cartography.sqlite')
  const runner = new GisWorkflowRunner(path, { session: { header: { cwd: workspace } } }, (_, { compiled }) =>
    ({ ...evidence, value, callId, nodeFingerprint: compiled.nodePlans[0].nodeFingerprint }))
  let runId
  try {
    const { workflow } = await runner.prepareWorkflow({
      schemaVersion: 'gis-workflow.v2', workflowId: 'print', name: 'Print', revision: 1,
      assetSnapshotDigest: manifest.assetSnapshotDigest,
      budget: { maxNodes: 1, maxFanOutItems: 1, maxWallClockSec: 30, maxCpuThreads: 4, maxRamMiB: 2048, allowGpu: false },
      nodes: [{ nodeId: 'print', kind: 'tool', toolName, params }], edges: [],
    }, { workspaceRoot: workspace })
    runId = runner.createRun(workflow, sessionId)
    const { run, fence } = runner.getRunSnapshot(runId)
    runner.approveRun(runId, { ...run, ...fence, approvedBy: 'reviewer' })
    await runner.startRun(runId, runner.acquireLease(runId, 'printer', fence))
  } finally {
    runner.close()
  }
  const store = new GisWorkflowStore(path)
  try {
    const { nodes: [node] } = store.getRunSnapshot(runId)
    const { metadata } = store.getStepReceipt(runId, 'print')
    assert.equal(node.state, 'completed')
    assert.deepEqual(metadata.visualQa, manifest.visualQa)
    assert.deepEqual(node.verifiedFacts, evidence.verifiedFacts)
    assert.ok(node.verifiedFacts.some(fact => fact.name === 'visualQa.passed'))
    assert.ok(node.verifiedFacts.every(fact => ['number', 'boolean'].includes(typeof fact.value)))
    assert.equal(receiptHash(node.verifiedFacts), metadata.verifiedFactsDigest)
  } finally {
    store.close()
  }
}

test('the live Studio and production tools bind QML and QPT across activation and rollback', {
  timeout: 65_000,
}, async t => {
  const scope = await isolated(t)
  const { root, workspace, ctx } = scope
  assert.equal(runPython(scope, fixtures, 'projects'), backendVersion)
  const registryRoot = join(root, 'registry')
  const sourceDirectory = join(root, 'map-assets')
  await mkdir(registryRoot)
  await mkdir(sourceDirectory)
  await mkdir(join(workspace, 'runs'))
  const registry = new AssetRegistry(registryRoot)
  await ctx.plugin(Studio, { trustedRoots: [workspace], python, registryRoot })
  await ctx.plugin(LayoutBridge)
  await ctx.plugin(Production, {
    trustedRoots: [workspace], python, registryRoot, cartography: true, qgisPrefix: '/usr', qgisVersion: backendVersion,
    maxZones: 20, memoryBytes: 2048 * mib, timeoutMs: 25_000, maxFileBytes: 4 * mib, maxOutputBytes: 8 * mib,
  })
  const sessionId = 'assets'
  const call = toolCaller(ctx, workspace, sessionId)
  const opened = await call('gis.qgis.handover', { action: 'open', projectPath: projectA })
  assert.equal(opened.mode, 'mode_b')
  const worker = ctx.gisQgisStudio.current(sessionId, workspace)
  const pid = worker.pid
  assert(Number.isInteger(pid))
  const { layers: [{ layerId }], layouts: [{ layoutId }] } = await call('gis.qgis.inspect', {})
  const qml = (await worker.exportDocument({ format: 'qml', layerId })).value.document
  const renderer = qml.match(/<renderer-v2[\s\S]*?<\/renderer-v2>/u)?.[0]
  assert(renderer?.includes('40,90,140,255'))
  const qpt = (await worker.exportDocument({ format: 'qpt', layoutId })).value.document.replace(/<!DOCTYPE[^>]*>/u, '')
  await writeFile(join(sourceDirectory, 'sheet.qpt'), qpt)
  const sync = edit => call('gis.qgis.sync', { revision: worker.projectRevision, edit })
  async function activate(version, color) {
    const colored = renderer.replace(/"40,90,140,255(?:,[^"]*)?"/gu, `"${color}"`)
    assert.notEqual(colored, renderer)
    const style = `<qgis version="${backendVersion}" styleCategories="Symbology">${colored}<layerGeometryType>0</layerGeometryType></qgis>`
    await writeFile(join(sourceDirectory, 'places.qml'), style)
    await registry.installPack({ packId: 'maps', version, kind: 'template', sourceDirectory, files: ['places.qml', 'sheet.qpt'] })
    return registry.activatePack('maps', version)
  }

  async function render(snapshot, name, replace) {
    const { assetSnapshotDigest: snapshot_digest, activePacks: [pack] } = snapshot
    const metadata = (format, asset_id) => {
      const file = pack.files.find(entry => entry.path === asset_id + '.' + format)
      assert(file, asset_id)
      return { format, asset_id, snapshot_digest, version: pack.version, sha256: file.sha256 }
    }
    const { format: styleFormat, ...style } = metadata('qml', 'places')
    const { format: templateFormat, ...template } = metadata('qpt', 'sheet')
    const styled = await sync({ action: 'style', layerId, assetId: 'places' })
    assert.deepEqual(styled.layers[0].style_asset, style)
    const templated = await sync({ action: 'template', name: 'registry-sheet', assetId: 'sheet', replace })
    const hot = templated.layouts.find(layout => layout.name === 'registry-sheet')
    assert.deepEqual(hot?.template_asset, template)
    const templateFrame = await sync({ action: 'render', layoutId: hot.layoutId })
    assert.deepEqual(templateFrame.template_asset, template)
    assert(templateFrame.bytes > 0)
    const canvas = png((await worker.render(view)).png)

    const output = 'runs/' + name
    const params = {
      layers: [{ id: 'places', title: 'Places', source: 'places.geojson', styleAsset: { assetId: 'places' } }],
      layoutTemplate: { assetId: 'sheet' }, output,
    }
    const value = await call('map.produce_cartography', params)
    const { manifest } = value
    await checkCartographyCheckpoint(scope, params, value)
    assert.equal(manifest.assetSnapshotDigest, snapshot_digest)
    assert.equal(manifest.frameCount, 1)
    assert.equal(manifest.styledLayerCount, 1)
    assert.deepEqual(manifest.boundAssets, [
      { target: 'places', format: styleFormat, ...style },
      { target: 'layout', format: templateFormat, ...template },
    ])
    assert.deepEqual(await json(join(workspace, output, 'production.json')), manifest)
    const layout = manifest.files.find(file => file.file === 'layout.png')
    assert(layout)
    const print = png(await artifact(join(workspace, output, layout.file), { sha256: layout.sha256, sizeBytes: layout.bytes }))
    assert.equal(worker.pid, pid)
    return { canvas, print }
  }

  const first = await activate('1', '210,10,20,255')
  const before = await render(first, 'red', false)
  const second = await activate('2', '10,20,210,255')
  assert.notEqual(second.assetSnapshotDigest, first.assetSnapshotDigest)
  const after = await render(second, 'blue', true)
  assert.equal(after.canvas.equals(before.canvas), false, 'Studio should display the new marker color')
  assert.equal(after.print.equals(before.print), false, 'Production should print the new marker color')
  const rollback = await registry.rollback(first.assetSnapshotDigest)
  assert.equal(rollback.assetSnapshotDigest, first.assetSnapshotDigest)
  const restored = await render(rollback, 'restored', true)
  assert.deepEqual(restored, before)
})

const guard = ({ projectId, leaseGeneration, projectRevision }) => ({ projectId, leaseGeneration, projectRevision })

function state(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.kind, 'project')
  assert(reply.project)
  return reply.project
}

function frameBytes(reply) {
  assert(reply.frame?.png, JSON.stringify({ ok: reply.ok, code: reply.code, kind: reply.kind }))
  return png(Buffer.from(reply.frame.png, 'base64'))
}

test('Studio adapts to host Xpra and preserves Mode B editing and crash recovery', {
  timeout: 125_000,
}, async t => {
  const scope = await isolated(t)
  const { workspace, scratch, ctx } = scope
  const { status: probe } = await resolveModeA()
  assert.equal(runPython(scope, fixtures, 'projects'), backendVersion)
  for (const service of [Llm, AgentRegistry, AgentLoop, TypertRegistry, RemoteAccess]) await ctx.plugin(service)
  await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  await ctx.plugin(WorkspaceFiles)
  await ctx.plugin(DesktopStudio, { trustedRoots: [workspace], python, ticketTtlMs })
  await ctx.plugin(GisDataPreview, { workspaceRoot: workspace, python })
  await ctx.plugin(TypertGateway)
  const sessionId = 'studio'
  await ctx.agents.create({
    sessionId, meta: { cwd: workspace }, agentOptions: { provider: 'fixture', model: 'offline' },
  })
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const remote = (method, args) => ctx.typertGateway.invoke({
    peer, signal: t.signal, namespace: 'gisDataPreview', method, args: { workspaceFileScopeId: sessionId, ...args },
  })
  const project = request => remote('qgisProject', { request })
  const interact = (frame, command) => remote('qgisInteract', {
    path: projectA, frameKey: { projectRevision: frame.projectRevision, requestSeq: frame.requestSeq }, command,
  })
  const studio = ctx.gisQgisStudio
  const current = () => studio.current(sessionId, workspace)
  const initial = await project({ action: 'open', projectPath: projectA })
  const original = state(initial)
  assert.equal(original.path, projectA)
  assert.equal(original.title, 'Project A')
  const firstWorker = current()
  const firstPid = firstWorker.pid
  assert(Number.isInteger(firstPid))
  const [reportedProbe, available, listing] = await Promise.all([
    studio.modeA.probe(),
    remote('qgisFrame', { path: projectA, pixel: null }),
    project({ action: 'list_projects' }),
  ])
  const fallback = { code: 'QGIS_VIEWER_UNAVAILABLE', fallbackMode: 'mode-b' }
  const expectedProbe = probe.available ? probe : {
    ...probe,
    ...fallback,
    guidance: 'Use Mode B with an approved .qgz or .qgs project and offscreen PyQGIS. '
      + 'If a Mode A handover is pending, abort it before resuming the preview.',
  }
  assert.deepEqual(reportedProbe, expectedProbe)
  assert.deepEqual(listing, { ok: true, kind: 'projects', projects: [projectA, projectB], truncated: false,
    ...(probe.available ? {} : fallback) })
  if (!probe.available) {
    assert.equal(probe.fallbackMode, 'mode-b')
    assert.equal(probe.xpraVersion, null)
    assert(probe.reason.guidance)
    assert.equal(probe.missingHelpers.length > 0, probe.reason.code === 'MISSING_HELPERS')
    t.diagnostic(`Xpra live first frame pending. ${probe.reason.code}. ${probe.reason.guidance}`)
  }
  assert.equal(available.ok, true)
  assert.deepEqual(frameBytes(available), frameBytes(initial))
  assert.equal(current().pid, firstPid)
  assert.equal(studio.lease(sessionId).mode, 'mode_b')

  const vector = original.layers.find(layer => layer.kind === 'vector')
  assert(vector)
  const { layerId } = vector
  const styled = await interact(initial.frame, {
    action: 'set_layer_style', layerId, opacity: 0.45, colorRamp: 'plasma',
    classification: { kind: 'graduated', field: 'score', method: 'equal_interval', classes: 3 },
  })
  assert.equal(styled.ok, true, JSON.stringify(styled))
  assert.equal(styled.result.opacity, 0.45)
  assert.equal(frameBytes(styled).equals(frameBytes(initial)), false)
  const filter = { action: 'set_layer_filter', layerId }
  const filtered = await interact(styled.frame, { ...filter, expression: '"score" >= 20' })
  assert.equal(filtered.ok, true, JSON.stringify(filtered))
  assert.equal(filtered.result.matchedCount, 3)
  const unselected = frameBytes(filtered)
  assert.equal(unselected.equals(frameBytes(styled)), false)
  assert.deepEqual(await interact(filtered.frame, { ...filter, expression: '"score" >=' }), { ok: false, code: 'INVALID_EXPRESSION' })
  const afterInvalid = await remote('qgisFrame', { path: projectA, pixel: null })
  assert.deepEqual(afterInvalid, { ok: true, frame: filtered.frame })

  const query = { action: 'query_attributes', layerId }
  const pageArgs = { ...query, limit: 2, orderBy: { field: 'score', direction: 'desc' } }
  const page = await interact(filtered.frame, pageArgs)
  assert.equal(page.ok, true, JSON.stringify(page))
  assert.deepEqual(page.result.rows.map(row => row.fid), [9, 11])
  assert.equal(page.result.totalCount, 3)
  assert.equal(page.result.filteredCount, 3)
  const nextPage = await interact(filtered.frame, { ...pageArgs, offset: 2 })
  assert.equal(nextPage.ok, true, JSON.stringify(nextPage))
  const largeFid = '9007199254740993'
  assert.deepEqual(nextPage.result.rows.map(row => row.fid), [largeFid])
  const select = { action: 'select_features', layerId }
  const byFid = await interact(filtered.frame, { ...select, fids: [page.result.rows[0].fid] })
  assert.equal(byFid.ok, true, JSON.stringify(byFid))
  assert.deepEqual(byFid.result.selectedFids, [9])
  assert.equal(frameBytes(byFid).equals(unselected), false)
  const byMap = await interact(byFid.frame, { ...select, point: { x: 9.5, y: 20.5, tolerance: 0.04 } })
  assert.equal(byMap.ok, true, JSON.stringify(byMap))
  assert.deepEqual(byMap.result.selectedFids, [largeFid])
  assert.equal(frameBytes(byMap).equals(frameBytes(byFid)), false)
  assert.equal(frameBytes(byMap).equals(unselected), false)
  const selected = await interact(byMap.frame, { ...query, selectedOnly: true })
  assert.equal(selected.ok, true, JSON.stringify(selected))
  assert.deepEqual(selected.result.selectedFids, [largeFid])
  assert.deepEqual(selected.result.rows.map(row => row.fid), [largeFid])
  const cleared = await interact(byMap.frame, { ...select, mode: 'clear' })
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.deepEqual(frameBytes(cleared), unselected)

  const [{ layoutId }] = original.layouts
  const readLayout = async active => {
    const result = await project({ action: 'inspect_layout', layoutId, guard: guard(active) })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.kind, 'layout')
    return { items: result.items, png: png(Buffer.from(result.png, 'base64')) }
  }
  const active = state(await project({ action: 'status' }))
  const beforeLayout = await readLayout(active)
  const heading = beforeLayout.items.find(item => item.kind === 'label')
  assert.equal(heading?.text, 'Original heading')
  const updateLabel = (owner, text) => project({
    action: 'update_layout_item', layoutId, itemId: heading.itemId, guard: guard(owner),
    changes: { text, xMm: 125, fontSize: 16 },
  })
  const edited = state(await updateLabel(active, 'Draft heading'))
  const editedLayout = await readLayout(edited)
  assert.equal(editedLayout.png.equals(beforeLayout.png), false)
  assert(edited.dirty)

  const leaseA = studio.lease(sessionId)
  const switched = state(await project({ action: 'switch', projectPath: projectB, guard: guard(edited) }))
  assert.equal(switched.path, projectB)
  assert.equal(switched.title, 'Project B')
  assert.equal(switched.dirty, false)
  assert.notEqual(switched.projectId, edited.projectId)
  assert(switched.leaseGeneration > edited.leaseGeneration)
  assert(switched.projectRevision > edited.projectRevision)
  assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' })
  assert.throws(() => studio.current(sessionId, workspace, leaseA), { code: 'STALE_LEASE' })
  await assert.rejects(firstWorker.inspect(), { code: 'STALE_LEASE' })
  assert.deepEqual(await project({ action: 'save', guard: guard(edited) }), { ok: false, code: 'STALE' })

  const returned = state(await project({ action: 'switch', projectPath: projectA, guard: guard(switched) }))
  assert.equal(returned.path, projectA)
  assert.equal(returned.draftRecovery.available, true)
  const recover = owner => {
    const { projectDigest, revision, lease } = owner.draftRecovery
    return project({ action: 'recover_draft', guard: guard(owner), draft: { projectDigest, revision, lease } })
  }
  const reapplied = state(await recover(returned))
  const lastEdit = await updateLabel(reapplied, 'Recovered heading')
  const beforeCrash = state(lastEdit)
  const editedMap = frameBytes(lastEdit)
  const expectedLayout = await readLayout(beforeCrash)
  assert.equal(expectedLayout.png.equals(editedLayout.png), false)
  const draftFile = join(workspace, '.gis-studio-drafts', beforeCrash.projectId + '.json')
  const persisted = await json(draftFile)
  assert.equal(persisted.projectDigest, original.sha256)
  assert.equal(persisted.revision, beforeCrash.projectRevision)
  assert.equal(persisted.lease, beforeCrash.leaseGeneration)
  assert.equal(persisted.operationCount, 4)
  assert.equal(sha256(await readFile(join(workspace, projectA))), original.sha256)

  const worker = current()
  const killedPid = worker.pid
  assert(Number.isInteger(killedPid))
  assert(process.kill(killedPid, 'SIGKILL'))
  const deadline = AbortSignal.timeout(12_000)
  while (worker.pid === undefined || worker.pid === killedPid) await delay(25, undefined, { signal: deadline })
  assert.throws(() => process.kill(killedPid, 0), { code: 'ESRCH' })
  const restarted = await project({ action: 'status' })
  const pending = state(restarted)
  assert.equal(pending.dirty, false)
  assert(pending.projectRevision > beforeCrash.projectRevision)
  const { summary, updatedAt, ...draft } = pending.draftRecovery
  assert(summary && Number.isFinite(Date.parse(updatedAt)))
  assert.deepEqual(draft, {
    available: true, stale: false, operationCount: 4, projectDigest: original.sha256,
    revision: persisted.revision, lease: persisted.lease,
  })
  assert.equal(frameBytes(restarted).equals(editedMap), false)
  const recovered = await recover(pending)
  const recoveredProject = state(recovered)
  assert.equal(recoveredProject.dirty, true)
  assert(recoveredProject.projectRevision > pending.projectRevision)
  assert.deepEqual(frameBytes(recovered), editedMap)
  const recoveredLayout = await readLayout(recoveredProject)
  assert.deepEqual(recoveredLayout.png, expectedLayout.png)
  const recoveredLabel = recoveredLayout.items.find(item => item.itemId === heading.itemId)
  assert.equal(recoveredLabel?.text, 'Recovered heading')
  assert.equal(recoveredLabel?.xMm, 125)
  assert.equal(recoveredLabel?.fontSize, 16)
  const recoveredRows = await interact(recovered.frame, query)
  assert.equal(recoveredRows.ok, true, JSON.stringify(recoveredRows))
  assert.equal(recoveredRows.result.totalCount, 3)
  assert.deepEqual(recoveredRows.result.selectedFids, [])

  const saved = await project({ action: 'save', guard: guard(recoveredProject) })
  const stored = state(saved)
  assert.equal(stored.dirty, false)
  assert.deepEqual(stored.draftRecovery, { available: false })
  assert.notEqual(stored.sha256, original.sha256)
  assert.equal(stored.sha256, sha256(await readFile(join(workspace, projectA))))
  await absent(draftFile)
  assert.deepEqual(frameBytes(saved), editedMap)
  assert.deepEqual((await readLayout(stored)).png, expectedLayout.png)

  if (probe.available) {
    const evidence = await verifyModeADesktop({ studio, sessionId, scratch, python, probe, signal: t.signal })
    t.diagnostic(JSON.stringify(evidence))
  } else {
    const handover = await studio.beginModeAHandover(sessionId)
    await assert.rejects(studio.modeA.start(handover), { code: 'MODE_A_UNAVAILABLE', cause: expectedProbe })
    assert.equal((await studio.abortModeAHandover(handover)).mode, 'mode_b')
    const resumed = await project({ action: 'status' })
    assert.equal(state(resumed).sha256, stored.sha256)
    assert.deepEqual(frameBytes(await remote('qgisFrame', { path: projectA, pixel: null })), frameBytes(resumed))
    await absent(handover.privateCopyPath)
  }
})
