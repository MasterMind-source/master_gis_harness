/** Batch delivery through native tools, the SQLite ledger and the ZIP worker. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import Planning, { compileGisWorkflowV2 } from '@deepseek-ai/dsh-gis-agent-planning'
import { confirmAndMountExtension, ExtensionSnapshotStore, runExtensionTrial } from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import { exportEngineeringDelivery, exportResearchRoCrate, verifyDagRunDelivery } from '@deepseek-ai/dsh-gis-delivery-export'
import * as Convert from '@deepseek-ai/dsh-gis-io-convert'
import * as MapStatistics from '@deepseek-ai/dsh-gis-map-statistics'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import { verifyDagReceiptBundle } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import * as RasterStatistics from '@deepseek-ai/dsh-gis-raster-statistics'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import * as VectorGeometry from '@deepseek-ai/dsh-gis-vector-geometry'
import * as WorkbenchPolicy from '@deepseek-ai/dsh-gis-workbench-policy'
import Llm from '@deepseek-ai/dsh-llm'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import { workflowBatchSummaryCsv, workflowBatchSummaryJson } from '../../packages/schedule/schedule/src/workflow-batch-summary.ts'
import GisWorkflowDagHost from '../../packages/schedule/schedule/src/workflow-dag-host.ts'
import { verifyStepReceipt } from '../../packages/schedule/schedule/src/workflow-receipts.ts'
import { GisWorkflowRunner } from '../../packages/schedule/schedule/src/workflow-runner.ts'
import { nativeHost } from '../gis-data-contracts/native-host.mjs'

const python = '/usr/bin/python3'
const mib = 2 ** 20
const formats = ['png', 'svg', 'pdf']
const chartTool = 'map.statistics.chart'
const decodeTool = 'gis_format_decode'
const operatorTool = 'gis_extension_run_operator'
const image = 'gis-oci-sci:v9'
const imageDigest = 'sha256:00c655ee33eeac46d7e244388c80e5fee235b00d99c585e4e11d214f8c325f1e'
const approval = { confirmed: true, approvedBy: 'phase3-reviewer', approvalNote: 'Reviewed the offline trial and outputs' }
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fingerprint = bytes => ({ sha256: sha256(bytes), sizeBytes: bytes.length })
const id = entity => entity['@id']
const properties = entity => Object.fromEntries(entity.additionalProperty.map(({ name, value }) => [name, value]))
const tool = (nodeId, toolName, params) => ({ kind: 'tool', nodeId, toolName, params })
const edge = (fromNodeId, fromPort, toNodeId, toPort) => ({
  edgeId: fromNodeId + '-' + toNodeId + '-' + toPort, fromNodeId, fromPort, toNodeId, toPort,
})

async function isolated(run) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'gis-batch-delivery-'))
  const workspace = join(root, 'work')
  const scratch = join(root, 'scratch')
  const target = { storeRoot: join(root, 'store'), keyDirectory: join(root, 'keys') }
  const cleanups = []
  const env = {
    TMPDIR: scratch, NARB_NATIVE_CACHE_DIR: join(root, 'native-cache'),
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: 'L1_OCI',
  }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  try {
    await mkdir(scratch, { mode: 0o700 })
    await mkdir(join(workspace, 'runs'), { recursive: true, mode: 0o700 })
    Object.assign(process.env, env)
    await run({ root, workspace, target, cleanups })
  } finally {
    const errors = []
    try {
      for (const dispose of cleanups.reverse()) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      assert.deepEqual(await readdir(scratch), [])
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) await chmod(join(entry.parentPath, entry.name), 0o700)
      }
      await rm(root, { recursive: true })
    }
    if (errors.length) throw new AggregateError(errors, 'Could not dispose the batch workbench')
  }
}

const fixtureWorker = fileURLToPath(new URL('./v9-phase3-fixtures.py', import.meta.url))

async function generateResearch({ workspace }) {
  return withSandbox({
    root: workspace, worker: fixtureWorker, image: 'sci', inputs: [], inputBytes: 1, outputBytes: mib, stdoutBytes: 4096,
  }, AbortSignal.timeout(60_000), async job => {
    const { outputs, stdout } = await job.run({}, ['--research'])
    assert.equal(stdout, '')
    await job.readback()
    const paths = ['temperature-2024-north.nc', 'temperature-2025-south.nc']
    assert.deepEqual(Object.keys(outputs).sort(), paths)
    const inputs = new Map()
    for (const path of paths) {
      await copyFile(join(job.output, path), join(workspace, path))
      inputs.set(path, { sha256: outputs[path].sha256, sizeBytes: outputs[path].bytes })
    }
    return inputs
  })
}

async function workbench({ root, workspace, target, cleanups }, publicKey) {
  const ctx = await nativeHost({ after: fn => cleanups.push(fn) }, workspace)
  ctx.baseUrl = pathToFileURL(root + '/').href
  ctx.provide('profileContext', { name: 'phase3', dir: root, home: root, cwd: workspace, startedBundles: [], overlays: [] })
  for (const service of [Loader, PluginManager, Llm, AgentRegistry, AgentLoop]) await ctx.plugin(service)
  await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  new WorkspaceFiles(ctx, { maxBytes: 65536, maxFileBytes: 8 * mib, maxLines: 100, maxEntries: 100 })
  let extensions
  if (publicKey) {
    const publicKeyPath = join(root, 'public.pem')
    await writeFile(publicKeyPath, publicKey.pem, { mode: 0o600, flag: 'wx' })
    extensions = { storeRoot: target.storeRoot, publicKeyPath, trustDomain: publicKey.trustDomain,
      revocationPublicKeyPath: publicKeyPath }
  }
  await ctx.plugin(Activation, {
    schemaVersion: 1, revision: 'phase3', ...(extensions && { extensions }),
    entries: (extensions ? ['gis-io-convert', 'gis-plugin-activation', 'gis-map-statistics'] :
      ['gis-vector-geometry', 'gis-raster-statistics', 'gis-map-statistics']).map(id =>
      ({ id, binding: null, requires: [], optional: [], readiness: 'not-required' })),
  })
  const limits = { python, maxFileBytes: 8 * mib, maxOutputBytes: 8 * mib, timeoutMs: 60_000 }
  if (extensions) {
    await ctx.plugin(Convert, {
      ...limits, workspaceRoot: workspace, extensions, runtimeManifest: join(root, 'runtime.json'),
      maxBatchBytes: 8 * mib, maxFeatures: 1000, maxCells: 1000,
    })
  } else {
    await ctx.plugin(VectorGeometry, {
      ...limits, workspaceRoot: workspace, maxFeatures: 100, maxFields: 20,
      maxVertices: 100, maxTotalVertices: 1000, maxMemoryBytes: 1536 * mib,
    })
    await ctx.plugin(RasterStatistics, {
      ...limits, trustedRoots: [workspace], maxZones: 100, maxCells: 1000, maxComparisons: 1000, memoryBytes: 1024 * mib,
    })
  }
  await ctx.plugin(MapStatistics, { workspaceRoot: workspace })
  await ctx.plugin(Planning, extensions ? { extensions } : {})
  await ctx.plugin(WorkbenchPolicy, { workspaceRoot: workspace })
  const databasePath = join(root, 'workflow.sqlite')
  await ctx.loader.create({ id: 'workflow-host', name: new URL(
    '../../packages/schedule/schedule/src/workflow-dag-host.ts', import.meta.url).href, config: { databasePath } })
  await ctx.loader.await()
  const handle = await ctx.agents.create({
    sessionId: 'phase3-workbench', meta: { cwd: workspace }, agentOptions: { provider: 'fixture', model: 'offline' },
  })
  cleanups.push(() => handle.dispose())
  const { agent } = handle
  assert(ctx.gisWorkflowDag)
  using db = new DatabaseSync(databasePath, { readOnly: true })
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
  return { ctx, agent, session: agent.session, databasePath, extensions, workspace }
}

function draft(workflowId, nodes, edges, maxFanOutItems) {
  return {
    schemaVersion: 'gis-workflow.v2', workflowId, revision: 1, name: workflowId, assetSnapshotDigest: 'none',
    budget: { maxNodes: nodes.length, maxWallClockSec: 240, maxCpuThreads: 2, maxRamMiB: 2048, allowGpu: false, maxFanOutItems },
    nodes, edges,
  }
}

function openRunner(host, calls, beforeCall) {
  const { ctx, agent, databasePath, extensions } = host
  return new GisWorkflowRunner(databasePath, agent, async (owner, request, signal) => {
    beforeCall?.(request)
    const { nodeId, compiled, bindings, batch } = request
    const { node } = compiled.nodePlans.find(plan => plan.node.nodeId === nodeId)
    assert.equal(owner, agent)
    assert(ctx.tools.executable(node.toolName, agent), node.toolName)
    const result = await ctx.gisAgentPlanning.executeWorkflowNode(owner, request, signal)
    assert.equal(result.verified, true, JSON.stringify({ nodeId, diagnostic: result.diagnostic, value: result.value }))
    calls.push({ nodeId, toolName: node.toolName, itemKey: batch?.itemKey, bindings, result })
    return result
  }, extensions)
}

async function approve(runner, workflow, { session, workspace }) {
  const compiled = await runner.prepareWorkflow(workflow, { workspaceRoot: workspace })
  const runId = runner.createRun(compiled.workflow, session.id)
  const snapshot = runner.getRunSnapshot(runId)
  assert.deepEqual(snapshot.run.workflow, compiled.workflow)
  runner.approveRun(runId, { ...compiled.approvalDigests, ...snapshot.fence, approvedBy: approval.approvedBy })
  return { compiled, runId, fence: runner.acquireLease(runId, 'phase3-first-owner', snapshot.fence) }
}

function unzip(path) {
  const encoded = execFileSync(python, ['-IB', '-c', [
    'import base64, json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    '    names = archive.namelist()',
    '    assert len(set(names)) == len(names) and archive.testzip() is None',
    '    print(json.dumps({name: base64.b64encode(archive.read(name)).decode() for name in names}))',
  ].join('\n'), path], { encoding: 'utf8', maxBuffer: 16 * mib })
  return new Map(Object.entries(JSON.parse(encoded)).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64')]))
}

function chartSizes(entries, count) {
  const sizes = {}
  for (const [path, bytes] of entries) {
    if (!path.startsWith('charts/')) continue
    const format = path.split('.').at(-1)
    assert(bytes.length > 1000, path)
    if (format === 'png') {
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      assert(bytes.readUInt32BE(16) > 1000 && bytes.readUInt32BE(20) > 1000)
    } else if (format === 'svg') {
      assert.match(bytes.toString('utf8'), /<svg\s/u)
    } else {
      assert.equal(format, 'pdf')
      assert.equal(bytes.toString('ascii', 0, 5), '%PDF-')
    }
    sizes[format] ??= []
    sizes[format].push(bytes.length)
  }
  assert.deepEqual(Object.fromEntries(Object.entries(sizes).map(([format, list]) => [format, list.length])),
    { png: count, svg: count, pdf: count })
  return sizes
}

function receipts({ ctx, session }, runId, compiled) {
  const bundle = ctx.gisWorkflowDag.exportRunReceipts(session.id, runId)
  assert.equal(bundle.state, 'completed')
  assert.equal(bundle.dagDigest, compiled.approvalDigests.graphDigest)
  assert.deepEqual(verifyDagReceiptBundle(bundle, verifyStepReceipt), bundle)
  assert.throws(() => ctx.gisWorkflowDag.exportRunReceipts('other-session', runId), { code: 'RUN_NOT_FOUND' })
  assert.equal(session.snapshotEvents().length, 0)
  return bundle
}

const deliverySettings = workspaceRoot => ({ workspaceRoot, python, maxSourceBytes: 8 * mib, timeoutMs: 90_000 })

async function readArchive(workspace, delivery) {
  const path = join(workspace, delivery.output.path)
  const bytes = await readFile(path)
  assert.deepEqual(fingerprint(bytes), { sha256: delivery.output.sha256, sizeBytes: delivery.output.sizeBytes })
  const content = unzip(path)
  assert.deepEqual([...content.keys()].sort(), [...delivery.members, delivery.manifest].map(row => row.packagePath).sort())
  for (const { packagePath, sizeBytes, sha256 } of [...delivery.members, delivery.manifest]) {
    assert.deepEqual(fingerprint(content.get(packagePath)), { sizeBytes, sha256 })
  }
  return content
}

test('engineering delivery follows repaired zones through statistics, charts and ZIP readback', { timeout: 300_000 }, async t => {
  await isolated(async scope => {
    execFileSync(python, ['-IB', fixtureWorker, scope.workspace])
    const host = await workbench(scope)
    const { ctx, session, workspace } = host
    const spatial = { declaredCrs: 'EPSG:32654', declaredUnit: 'meter' }
    const workflow = draft('engineering-delivery', [
      { ...spatial, nodeId: 'dirty', kind: 'input', params: { dataType: 'vector', path: 'dirty-zones.gpkg' } },
      { ...spatial, nodeId: 'grid', kind: 'input', params: { dataType: 'raster', path: 'values.tif' } },
      tool('repair', 'vector.geometry.repair', {
        layer: 'zones', output: 'zones.gpkg', method: 'make_valid', onTypeChange: 'preserve_multi',
      }),
      tool('statistics', 'raster.zonal_statistics', {
        bands: [1], zoneLayer: 'zones', zoneIdField: 'zone', output: 'zonal.json',
        statistics: ['count', 'mean', 'valid_area'], weighting: 'COVERAGE_FRACTION',
        boundaryRule: 'EXACT_COVERAGE', nodataPolicy: 'EXCLUDE_DECLARED_NODATA_AND_MASK',
      }),
      tool('figure', chartTool, {
        title: 'Temperature by repaired zone', xLabel: 'Zone', yLabel: 'Temperature (K)',
        output: 'runs/zonal-chart', formats, memoryTierGiB: 1,
        source: { type: 'box_plot', selector: ['results'], fields: { group: 'zoneId', value: 'mean' } },
      }),
    ], [
      edge('dirty', 'output', 'repair', 'input'), edge('repair', 'output', 'statistics', 'zones'),
      edge('grid', 'output', 'statistics', 'raster'), edge('statistics', 'output', 'figure', 'sourcePath'),
    ], 1)
    const calls = []
    const runner = openRunner(host, calls)
    let approved
    try {
      approved = await approve(runner, workflow, host)
      const completed = await runner.startRun(approved.runId, approved.fence)
      assert.equal(completed.run.state, 'completed', JSON.stringify(completed.run.error))
    } finally {
      runner.close()
    }
    const { runId, compiled } = approved
    assert.deepEqual(calls.map(call => call.toolName), ['vector.geometry.repair', 'raster.zonal_statistics', chartTool])
    assert.equal(calls[0].result.value.report.repaired, 1)
    assert.deepEqual(Object.fromEntries(calls[1].result.value.results.map(row => [row.zoneId, row.mean])), { east: 8, west: 2 })
    const chart = calls[2].result.value
    assert.equal(chart.sourceArtifact.sha256, sha256(await readFile(join(workspace, 'zonal.json'))))
    assert.equal(chart.renderer.dpi, 300)
    assert.equal(chart.renderer.network, 'none')

    const bundle = receipts(host, runId, compiled)
    const signal = AbortSignal.timeout(90_000)
    const readOriginal = file => readFile(join(workspace, file.path))
    const checked = await verifyDagRunDelivery(ctx.gisWorkflowDag, session.id, runId, verifyStepReceipt,
      (file, _step, control) => createReadStream(join(workspace, file.path), { signal: control }), signal)
    const delivery = await exportEngineeringDelivery(ctx, deliverySettings(workspace), {
      session, host: ctx.gisWorkflowDag, runId, verifyStep: verifyStepReceipt, output: 'engineering.zip', signal,
    })
    const contents = await readArchive(workspace, delivery)
    const manifest = JSON.parse(contents.get('manifest.json'))
    const report = JSON.parse(contents.get('reports/receipt-verification.json'))
    assert.deepEqual(report, manifest.verification)
    assert.equal(report.byteIntegrity, 'VERIFIED')
    assert.equal(report.receiptCount, bundle.receipts.length)
    assert.equal(report.orderedReceiptDigestsSha256, sha256(bundle.receipts.map(row => row.receiptDigest).join('')))
    assert.equal(report.artifactCount, checked.artifacts.length)
    assert.deepEqual(manifest.entries.map(row => row.packagePath).sort(),
      [...contents.keys()].filter(path => path !== 'manifest.json').sort())
    for (const row of manifest.entries) {
      const bytes = contents.get(row.packagePath)
      assert.deepEqual(fingerprint(bytes), { sha256: row.sha256, sizeBytes: row.sizeBytes })
      if (!row.source) continue
      const file = checked.artifacts.find(file => file.path === row.source.recordedPath)
      assert.equal(row.source.receiptDigest, file.receiptDigest)
      assert.equal(row.sha256, file.sha256)
      assert.equal(row.sizeBytes, file.sizeBytes)
      assert.deepEqual(bytes, await readOriginal(file))
    }
    assert(manifest.entries.some(row => row.category === 'results' && row.source?.recordedPath === 'zones.gpkg'))
    assert(manifest.entries.some(row => row.category === 'results' && row.source?.recordedPath === 'zonal.json'))
    t.diagnostic(JSON.stringify({
      chain: 'engineering', tools: calls.map(call => call.toolName), chartBytes: chartSizes(contents, 1),
      zipBytes: delivery.output.sizeBytes, verifiedReceipts: bundle.receipts.length, verifiedMembers: contents.size, sessionEvents: 0,
    }))
  })
})

const selectors = { format: 'netcdf', variable: 'temperature', time_slice: 0, level: 'none', crs: 'EPSG:4326', target_grid: 'native' }
const qaParams = { qa_variable: 'quality', bit_offset: 0, bit_width: 1, keep_codes: [1] }
const trendParams = { period: 2, min_segment_length: 2, artifact: 'json' }
const validationParams = { time_tolerance_seconds: 0, radius_m: 0, weighting: 'nearest', artifact: 'csv' }

async function loadCandidate(path) {
  const directory = fileURLToPath(new URL('../../lib/' + path + '/', import.meta.url))
  return { directory, descriptor: await json(join(directory, 'descriptor.json')), source: join(directory, 'payload') }
}

async function activate(scope) {
  const source = join(scope.root, 'bridge')
  await mkdir(source)
  await copyFile(new URL('./v9-phase3-science-bridge.py', import.meta.url), join(source, 'worker.py'))
  const bridge = (kind, callable, schema) => ({
    source, descriptor: {
      extension_id: 'phase3-' + callable, kind, image_profile: 'sci', capability_tags: [kind === 'codec' ? 'netcdf' : 'phase3.' + callable],
      version: '1', created_at: '2026-12-20T00:00:00Z', entrypoint: { runtime: 'python', module: 'worker', callable },
      schema: { type: 'object', properties: schema, required: Object.keys(schema), additionalProperties: false }, contract: {},
    },
  })
  const raster = await loadCandidate('codecs/cf-qa-scientific-codec')
  const trend = await loadCandidate('operators/long-term-time-series')
  const validation = await loadCandidate('operators/spatiotemporal-validation')
  const input = await readFile(join(scope.workspace, 'temperature-2024-north.nc'))
  const pairs = [{ timestamp: '2024-01-01T00:00:00Z', value: 280, climatology_mean: 279 }]
  const releases = {}
  for (const [{ source: payload, descriptor }, sample] of [
    [bridge('codec', 'decode', { variable: { type: 'string' } }), { params: { variable: 'temperature' }, inputs: { source: input } }],
    [raster, { params: { ...qaParams, trial_selection: {
      format: 'netcdf', variable: 'temperature', time_slice: 0, crs: 'EPSG:4326',
    } }, inputs: { source: input } }],
    [trend, { params: trendParams, inputs: { 'observations.json': await readFile(join(trend.directory, 'observations.json')) } }],
    [bridge('operator', 'collocate', {}), { params: {}, inputs: { source: JSON.stringify(pairs) } }],
    [validation, { params: validationParams, inputs: {
      'observations.json': await readFile(join(validation.directory, 'observations.json')),
    } }],
  ]) {
    const trial = await runExtensionTrial({ ...sample, source: payload, descriptor })
    assert.equal(trial.passed, true, JSON.stringify(trial))
    assert.deepEqual(trial.audit, { passed: true, findings: [] })
    assert.equal(trial.executed, true)
    assert.equal(trial.sandbox.backend, 'L1_OCI')
    assert.equal(trial.sandbox.image, image)
    assert.equal(trial.sandbox.network, 'none')
    assert(trial.readback.verified)
    const release = await confirmAndMountExtension({ ...scope.target, source: payload, descriptor, trial, approval })
    const { snapshot_id, trustDomain } = release.snapshot.manifest.descriptor
    assert.equal(trustDomain, 'local-authoring')
    const store = new ExtensionSnapshotStore(scope.target.storeRoot, release.publicKey.pem)
    const active = await store.resolveActive(descriptor.extension_id)
    assert.deepEqual(active, release.snapshot)
    const manifest_sha256 = sha256(await readFile(join(active.snapshotDirectory, 'manifest.json')))
    const signature = await json(join(active.snapshotDirectory, 'signature.json'))
    assert.equal(signature.algorithm, 'Ed25519')
    assert.equal(signature.manifest_sha256, manifest_sha256)
    assert.equal(release.selection.enabled, true)
    releases[descriptor.extension_id] = { ...release, snapshot_id, manifest_sha256 }
  }
  return releases
}

async function scientificWorkflow(workspace) {
  const keyFields = ['product', 'year', 'region']
  const keys = { product: 'string', year: 'year', region: 'string' }
  const sources = {
    cubes: { columns: { ...keys, path: 'path' }, inputs: { input_path: 'path' } },
    studies: { columns: { ...keys, series: 'resource' }, inputs: { series: 'series' } },
  }
  for (const [source, csv] of [
    ['cubes', 'product,year,region,path\ntemperature,2024,north,temperature-2024-north.nc\ntemperature,2025,south,temperature-2025-south.nc\n'],
    ['studies', 'product,year,region,series\ntemperature,2025,south,study-south\ntemperature,2024,north,study-north\n'],
  ]) {
    await writeFile(join(workspace, source + '.csv'), csv)
    sources[source].csv = await readFile(join(workspace, source + '.csv'), 'utf8')
  }
  const name = '{product}-{year}-{region}'
  const batch = { keyFields, sources, outputs: {
    'decode-output_dir': 'runs/' + name + '-observations',
    'qa-output_dir': 'runs/' + name + '-raster',
    'trend-output_dir': 'runs/' + name + '-trend',
    'pairs-output_dir': 'runs/' + name + '-pairs',
    'validate-output_dir': 'runs/' + name + '-validation',
    'figure-output': 'runs/{studies.series}-{year}-figure',
  } }
  const operator = (node, extension_id, params) => tool(node, operatorTool, { extension_id, params, output_dir: 'runs/' + node })
  return draft('research-delivery', [
    { nodeId: 'table', kind: 'input', params: { dataType: 'workspace-file[]', batch } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } },
    tool('decode', decodeTool, {
      ...selectors, time_slice: 'none', codec_extension_id: 'phase3-decode', output_dir: 'runs/decode', params: { variable: 'temperature' },
    }),
    tool('qa', decodeTool, {
      ...selectors, codec_extension_id: 'cf-qa-scientific-codec', output_dir: 'runs/qa', params: qaParams,
    }),
    operator('trend', 'long-term-time-series', trendParams),
    operator('pairs', 'phase3-collocate', {}),
    operator('validate', 'spatiotemporal-validation', validationParams),
    tool('figure', chartTool, {
      title: 'Temperature departures from climatology', xLabel: 'Departure (K)', yLabel: 'Frequency',
      output: 'runs/figure', formats, memoryTierGiB: 1,
      source: { type: 'error_distribution', fields: { residual: 'error' } },
    }),
    { nodeId: 'figures', kind: 'output', params: { dataType: 'chart-metadata[]' } },
  ], [
    edge('table', 'output', 'each', 'input'), edge('each', 'output', 'decode', 'input_path'),
    edge('each', 'output', 'qa', 'input_path'), edge('decode', 'artifact_ref', 'trend', 'input'),
    edge('trend', 'artifact_ref', 'pairs', 'input'), edge('pairs', 'artifact_ref', 'validate', 'input'),
    edge('validate', 'artifact_ref', 'figure', 'sourcePath'), edge('figure', 'chartMetadata', 'figures', 'input'),
  ], 2)
}

test('research batch resumes keyed offline extensions and exports a lightweight RO-Crate', { timeout: 480_000 }, async t => {
  await isolated(async scope => {
    const originalInputs = await generateResearch(scope)
    const releases = await activate(scope)
    const host = await workbench(scope, releases['phase3-decode'].publicKey)
    const { ctx, session, workspace, extensions } = host
    const workflow = await scientificWorkflow(workspace)
    const preview = compileGisWorkflowV2(workflow, { extensions })
    const samples = preview.nodePlans.find(plan => plan.node.nodeId === 'table').batch.samples
    const keys = samples.map(sample => sample.itemKey)
    assert.deepEqual(keys.map(key => JSON.parse(key)), [
      { product: 'temperature', year: 2024, region: 'north' }, { product: 'temperature', year: 2025, region: 'south' },
    ])
    assert.deepEqual(samples.map(sample => sample.inputs.series), ['study-north', 'study-south'])
    assert.deepEqual(samples.map(sample => sample.outputs['figure-output']), ['runs/study-north-2024-figure', 'runs/study-south-2025-figure'])
    const conflict = structuredClone(workflow)
    conflict.nodes[0].params.batch.outputs['figure-output'] = 'runs/collision'
    assert.throws(() => compileGisWorkflowV2(conflict, { extensions }),
      error => error.diagnostic?.code === 'OUTPUT_PATH_CONFLICT' && error.diagnostic.conflict.itemKey === keys[0])
    for (const { extensionBinding, node } of preview.nodePlans.filter(plan => plan.extensionBinding)) {
      const release = releases[extensionBinding.extension_id]
      assert.equal(node.params.snapshot_id, release.snapshot_id)
      assert.equal(node.params.expected_manifest_sha256, release.manifest_sha256)
    }

    const firstCalls = []
    let approved
    let checkpoint
    const first = openRunner(host, firstCalls, ({ nodeId, batch }) => {
      if (nodeId === 'qa' && batch.itemKey === keys[0]) first.pauseRun(approved.runId, approved.fence)
    })
    try {
      approved = await approve(first, workflow, host)
      const paused = await first.startRun(approved.runId, approved.fence)
      assert.equal(paused.run.state, 'paused', JSON.stringify(paused.run.error))
      checkpoint = first.listStepReceipts(approved.runId).filter(step => step.itemKey === keys[0])
      assert.equal(checkpoint.length, 7)
      assert(first.getStepReceipt(approved.runId, 'figure', keys[0]))
      assert.equal(first.listStepReceipts(approved.runId).some(step => step.itemKey === keys[1]), false)
    } finally {
      first.close()
    }
    const { runId } = approved
    const resumedCalls = []
    const resumed = openRunner(host, resumedCalls)
    try {
      const fence = resumed.acquireLease(runId, 'phase3-resumed-owner', approved.fence)
      assert(fence.expectedLeaseGeneration > approved.fence.expectedLeaseGeneration)
      const completed = await resumed.resumeRun(runId, fence)
      assert.equal(completed.run.state, 'completed', JSON.stringify(completed.run.error))
      assert.deepEqual(resumed.listStepReceipts(runId).filter(step => step.itemKey === keys[0]), checkpoint)
    } finally {
      resumed.close()
    }
    const tools = [decodeTool, operatorTool, operatorTool, operatorTool, chartTool, decodeTool]
    assert.deepEqual(firstCalls.map(call => [call.itemKey, call.toolName]), tools.map(name => [keys[0], name]))
    assert.deepEqual(resumedCalls.map(call => [call.itemKey, call.toolName]), tools.map(name => [keys[1], name]))
    for (const [index, calls] of [firstCalls, resumedCalls].entries()) {
      const [decoded, trend, , validation, figure, raster] = calls.map(call => call.result.value)
      assert.equal(decoded.value.observations, 6)
      assert.equal(raster.value.valid_pixels, 6)
      assert.deepEqual((await json(join(workspace, decoded.files[0].path))).observations.map(row => row.value),
        Array.from({ length: 6 }, (_, i) => 282.5 + index * 20 + i * 2))
      assert.equal(trend.value.n, 6)
      assert.equal(trend.value.theil_sen_mann_kendall.slope, 0.2)
      assert.equal(validation.value.n, 6)
      assert.equal(validation.value.Bias, 0)
      assert.equal(validation.value.RMSE, Math.sqrt(32 / 3))
      for (const { result: { value } } of calls.filter(call => call.toolName !== chartTool)) {
        assert.equal(value.sandbox.image, image)
        assert.equal(value.sandbox.network, 'none')
        assert.equal(value.sandbox.readback_verified, true)
      }
      assert.deepEqual(figure.sourceArtifact, { path: validation.files[0].path,
        sha256: validation.files[0].sha256, sizeBytes: validation.files[0].size_bytes })
      assert.equal(figure.summary.n, 6)
      assert.equal(figure.renderer.dpi, 300)
      assert.equal(figure.renderer.network, 'none')
    }

    const { compiled } = approved
    const approvedSamples = compiled.nodePlans.find(plan => plan.node.nodeId === 'table').batch.samples
    const bundle = receipts(host, runId, compiled)
    const summary = ctx.gisWorkflowDag.exportBatchSummary(session.id, runId)
    assert.deepEqual(summary.counts, { total: 2, completed: 1, reused: 1, skipped_business_error: 0, failed: 0, aborted: 0 })
    assert.deepEqual(summary.rows.map(row => [row.itemKey, row.status]), [[keys[0], 'reused'], [keys[1], 'completed']])
    const batchSummary = { json: workflowBatchSummaryJson(summary), csv: workflowBatchSummaryCsv(summary) }
    const delivery = await exportResearchRoCrate(ctx, deliverySettings(workspace), {
      session, host: ctx.gisWorkflowDag, runId, verifyStep: verifyStepReceipt, batchSummary,
      output: 'research.zip', signal: AbortSignal.timeout(90_000),
    })
    const contents = await readArchive(workspace, delivery)
    assert.deepEqual(JSON.parse(contents.get('receipts/dag-receipts.json')), bundle)
    assert.deepEqual(JSON.parse(contents.get('tables/batch-summary.json')), summary)
    assert.equal(contents.get('tables/batch-summary.csv').toString(), batchSummary.csv)
    const metadata = JSON.parse(contents.get('ro-crate-metadata.json'))
    assert.equal(metadata['@context'], 'https://w3id.org/ro/crate/1.1/context')
    const graph = new Map(metadata['@graph'].map(entity => [id(entity), entity]))
    assert.equal(graph.size, metadata['@graph'].length)
    const root = graph.get('./')
    assert.equal(root['@type'], 'Dataset')
    assert.equal(properties(root).dagDigest, compiled.approvalDigests.graphDigest)
    assert.deepEqual(properties(root).dagDefinition.edges, compiled.workflow.edges)
    for (const node of compiled.workflow.nodes) {
      const saved = properties(root).dagDefinition.nodes.find(entry => entry.nodeId === node.nodeId)
      assert.equal(saved.toolName, node.toolName)
      assert.deepEqual(saved.params, node.params)
    }
    assert.equal(id(graph.get('ro-crate-metadata.json').about), './')
    assert.equal(id(graph.get('ro-crate-metadata.json').conformsTo), 'https://w3id.org/ro/crate/1.1')
    assert.deepEqual(root.mentions.map(id), bundle.receipts.map(step => '#step-' + step.receiptDigest))

    const external = []
    const parts = new Set(root.hasPart.map(id))
    assert.equal(parts.size, root.hasPart.length)
    for (const step of bundle.receipts) {
      const action = graph.get('#step-' + step.receiptDigest)
      assert.equal(action['@type'], 'CreateAction')
      assert.equal(id(action.subjectOf), 'receipts/dag-receipts.json')
      assert.deepEqual(action.isBasedOn.map(id), step.upstreamReceiptDigests.map(digest => '#step-' + digest))
      for (const field of ['receiptDigest', 'dagDigest', 'inputDigest', 'paramsDigest']) {
        assert.match(step[field], /^[a-f0-9]{64}$/u)
        assert.equal(properties(action)[field], step[field])
      }
      if (step.toolName === null) continue
      assert.equal(step.metadata.imageDigest, imageDigest)
      assert.equal(properties(action).imageDigest, imageDigest)
      assert(action.instrument.some(ref => graph.get(id(ref)).identifier === imageDigest))
      if (step.metadata.extensionSnapshot) {
        const binding = step.metadata.extensionSnapshot
        const expected = releases[binding.extension_id]
        assert.equal(binding.snapshot_id, expected.snapshot_id)
        assert.equal(binding.manifest_sha256, expected.manifest_sha256)
        const extension = graph.get('#extension-' + binding.snapshot_id)
        assert(action.instrument.some(ref => id(ref) === id(extension)))
        assert.deepEqual(properties(extension), binding)
      }
    }
    for (const [path, bytes] of contents) {
      assert.doesNotMatch(path, /\.(?:nc|tiff?)$/iu)
      if (path === 'ro-crate-metadata.json') continue
      assert(parts.has(path))
      const entity = graph.get(path)
      const { sha256, workspacePath, receiptDigest } = properties(entity)
      assert.deepEqual(fingerprint(bytes), { sha256, sizeBytes: Number(entity.contentSize) })
      if (!workspacePath) continue
      const step = bundle.receipts.find(row => row.receiptDigest === receiptDigest)
      assert.equal(step.outputArtifacts.find(file => file.path === workspacePath).sha256, sha256)
      assert.deepEqual(bytes, await readFile(join(workspace, workspacePath)))
    }
    for (const part of [...parts].filter(part => !contents.has(part))) {
      const entity = graph.get(part)
      assert.match(part, /^urn:dsh:workspace-data:/u)
      assert.equal(entity['@type'], 'File')
      const { workspacePath, sha256, hashEvidence, receiptDigest } = properties(entity)
      const bytes = await readFile(join(workspace, workspacePath))
      assert.deepEqual(fingerprint(bytes), { sha256, sizeBytes: Number(entity.contentSize) })
      assert(![...contents.values()].some(member => member.includes(bytes)), workspacePath)
      const linkedSteps = receiptDigest.map(digest => graph.get('#step-' + digest))
      assert(linkedSteps.length > 0)
      if (workspacePath.endsWith('.nc')) {
        assert.deepEqual(fingerprint(bytes), originalInputs.get(workspacePath))
        assert.equal(entity.encodingFormat, 'application/x-netcdf')
        assert.equal(hashEvidence, 'recorded-at-execution')
        const consumingNodes = []
        for (const digest of receiptDigest) {
          const step = bundle.receipts.find(row => row.receiptDigest === digest)
          consumingNodes.push(step.stepId)
          if (step.stepId === 'table') {
            assert.deepEqual(step.metadata.inputFiles.find(file => file.path === workspacePath), {
              path: workspacePath, ...fingerprint(bytes), evidence: 'recorded-at-execution',
            })
          } else {
            const sample = approvedSamples.find(sample => sample.itemKey === step.itemKey)
            assert.equal(sample.inputs.input_path, workspacePath)
            assert.equal(step.metadata.batchInputDigest, sample.inputDigest)
            assert.equal(properties(graph.get('#step-' + digest)).params.input_path, workspacePath)
          }
        }
        assert.deepEqual(consumingNodes.sort(), ['decode', 'qa', 'table'])
        assert(linkedSteps.every(step => step.object.some(ref => id(ref) === part)))
      } else {
        assert.equal(entity.encodingFormat, 'image/tiff')
        assert.equal(hashEvidence, 'recorded-at-execution')
        assert.equal(linkedSteps.length, 1)
        assert(linkedSteps[0].result.some(ref => id(ref) === part))
        const producer = bundle.receipts.find(step => step.receiptDigest === receiptDigest[0])
        const artifact = producer.outputArtifacts.find(file => file.path === workspacePath)
        assert.deepEqual(fingerprint(bytes), { sha256: artifact.sha256, sizeBytes: artifact.sizeBytes })
      }
      external.push({ path: workspacePath, sha256, sizeBytes: bytes.length, evidence: hashEvidence })
    }
    assert.deepEqual(external.map(file => file.path).sort(), [
      'runs/temperature-2024-north-raster/qa-decoded.tif', 'runs/temperature-2025-south-raster/qa-decoded.tif',
      'temperature-2024-north.nc', 'temperature-2025-south.nc',
    ])
    t.diagnostic(JSON.stringify({
      chain: 'research', imageDigest,
      tools: firstCalls.map(({ nodeId, toolName, result }) => ({
        nodeId, toolName, ...(result.value.extension_id && { extensionId: result.value.extension_id }),
      })),
      signedSnapshots: Object.entries(releases).map(([extensionId, { snapshot_id, manifest_sha256 }]) =>
        ({ extensionId, snapshot_id, manifest_sha256 })),
      chartBytes: chartSizes(contents, 2), zipBytes: delivery.output.sizeBytes, verifiedMembers: contents.size,
      verifiedReceipts: bundle.receipts.length, externalReferences: external, embeddedHeavyBytes: 0,
      resume: { keys, initialToolCalls: firstCalls.length, resumedToolCalls: resumedCalls.length,
        reusedReceipts: checkpoint.length, reusedToolCalls: 0, summaryCounts: summary.counts },
    }))
  })
})

test('keyed observations reduce to an inline statistical chart and a linked research archive', { timeout: 480_000 }, async () => {
  await isolated(async scope => {
    const originalInputs = await generateResearch(scope)
    const releases = await activate(scope)
    const codec = Object.values(releases).find(({ snapshot }) =>
      snapshot.manifest.descriptor.capability_tags.includes('netcdf'))
    assert(codec)
    const host = await workbench(scope, codec.publicKey)
    const { ctx, session, workspace } = host
    const rows = [
      { region: 'south', path: 'temperature-2025-south.nc' },
      { region: 'north', path: 'temperature-2024-north.nc' },
    ]
    const workflow = draft('aggregate-delivery', [
      { nodeId: 'batch', kind: 'input', params: { dataType: 'workspace-file[]', batch: {
        keyFields: ['region'], sources: { cubes: { columns: { region: 'string', path: 'path' }, inputs: { input_path: 'path' }, rows } },
        outputs: { 'decode-output_dir': 'runs/{region}-observations' },
      } } },
      { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } },
      tool('decode', decodeTool, {
        ...selectors, time_slice: 'none', codec_extension_id: codec.snapshot.manifest.descriptor.extension_id,
        output_dir: 'runs/decode', params: { variable: 'temperature' },
      }),
      { nodeId: 'aggregate', kind: 'reduce', params: { strategy: 'numeric-summary', strategyVersion: 2, valueField: 'observations' } },
      tool('figure', chartTool, {
        title: 'Observations per region', xLabel: 'Regions', yLabel: 'Observations',
        output: 'runs/aggregate-figure', formats, memoryTierGiB: 1,
      }),
      { nodeId: 'delivery', kind: 'output', params: { dataType: 'chart-artifact[]' } },
      { nodeId: 'summary', kind: 'output', params: { dataType: 'reduce-summary' } },
    ], [
      edge('batch', 'output', 'each', 'input'), edge('each', 'output', 'decode', 'input_path'),
      edge('decode', 'value', 'aggregate', 'input'), edge('aggregate', 'chart', 'figure', 'chart'),
      edge('figure', 'outputs', 'delivery', 'input'), edge('aggregate', 'summary', 'summary', 'input'),
    ], 2)
    const calls = []
    const runner = openRunner(host, calls)
    let approved
    try {
      approved = await approve(runner, workflow, host)
      const completed = await runner.startRun(approved.runId, approved.fence)
      assert.equal(completed.run.state, 'completed', JSON.stringify(completed.run.error))
    } finally {
      runner.close()
    }
    const { runId, compiled } = approved
    const bundle = receipts(host, runId, compiled)
    const parents = bundle.receipts.filter(step => step.stepId === 'decode')
    const step = name => bundle.receipts.find(step => step.stepId === name)
    const reduce = step('aggregate')
    const { outputs } = reduce.metadata.reduce
    const chart = { type: 'box_plot', groups: [{ name: 'Values', values: [6, 6] }] }
    const keys = ['north', 'south'].map(region => JSON.stringify({ region }))
    assert.deepEqual(calls.map(call => [call.nodeId, call.itemKey]), [['decode', keys[0]], ['decode', keys[1]], ['figure', undefined]])
    assert.deepEqual(parents.map(parent => parent.itemKey), keys)
    assert.deepEqual(reduce.upstreamReceiptDigests, parents.map(parent => parent.receiptDigest))
    assert.equal(reduce.itemKey, '')
    assert.equal(reduce.toolName, null)
    assert.deepEqual(outputs.chart, chart)
    assert.deepEqual(outputs.table.rows.map(row => [row.itemKey, row.value]), keys.map(key => [key, 6]))
    assert.equal(outputs.summary.median, 6)
    assert.deepEqual(calls[2].bindings, { chart })
    const { renderer, summary, sourceArtifact } = calls[2].result.value
    assert.equal(summary.n, 2)
    assert.equal(renderer.network, 'none')
    assert.equal(sourceArtifact, undefined)

    for (const path of originalInputs.keys()) await rm(join(workspace, path))
    const exported = await exportResearchRoCrate(ctx, deliverySettings(workspace), {
      session, host: ctx.gisWorkflowDag, runId, verifyStep: verifyStepReceipt,
      output: 'aggregate.zip', signal: AbortSignal.timeout(90_000),
    })
    const archive = await readArchive(workspace, exported)
    chartSizes(archive, 1)
    assert.deepEqual(JSON.parse(archive.get('receipts/dag-receipts.json')), bundle)
    const metadata = JSON.parse(archive.get('ro-crate-metadata.json'))
    assert.equal(metadata['@context'], 'https://w3id.org/ro/crate/1.1/context')
    assert.equal(id(metadata['@graph'].find(entity => id(entity) === 'ro-crate-metadata.json').conformsTo), 'https://w3id.org/ro/crate/1.1')
    const graph = new Map(metadata['@graph'].map(entity => [id(entity), entity]))
    const action = receipt => graph.get('#step-' + receipt.receiptDigest)
    const resolve = refs => refs.map(ref => graph.get(id(ref)))
    const aggregate = action(reduce)
    assert.equal(aggregate['@type'], 'CreateAction')
    assert.deepEqual(resolve(aggregate.isBasedOn), parents.map(action))
    const inputs = resolve(aggregate.object)
    assert.deepEqual(inputs.map(entity => JSON.parse(entity.text)), outputs.table.rows)
    for (const [i, parent] of parents.entries()) assert(action(parent).result.some(ref => id(ref) === id(inputs[i])))
    const results = new Map(resolve(aggregate.result).map(entity => [properties(entity).port, entity]))
    assert.deepEqual(Object.fromEntries([...results].map(([port, entity]) => [port, JSON.parse(entity.text)])), outputs)
    const figure = action(step('figure'))
    assert.deepEqual(resolve(figure.isBasedOn), [aggregate])
    assert.deepEqual(resolve(figure.object), [results.get('chart')])
    assert.deepEqual(resolve(action(step('summary')).object), [results.get('summary')])
    const delivery = action(step('delivery'))
    assert.deepEqual(resolve(delivery.isBasedOn), [figure])
    assert.deepEqual(delivery.object, figure.result)
    assert(figure.result.length >= formats.length)
    for (const ref of figure.result) assert(archive.has(id(ref)))
    for (const [path, original] of originalInputs) {
      const file = [...graph.values()].find(entity => entity.name === path)
      assert.equal(properties(file).hashEvidence, 'recorded-at-execution')
      assert.deepEqual({ sha256: properties(file).sha256, sizeBytes: Number(file.contentSize) }, original)
      assert.equal(archive.has(path), false)
    }
  })
})
