/** Run serial GIS Web journeys against one private, persistent USD budget. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { compilePacks } from '../../packages/gis/bundle-manifest/packs.mjs'
import profiles from '../../packages/gis/bundle-manifest/profiles.json' with { type: 'json' }
import { createPrivateFile, privatePrincipal, readPrivate, trustedPython } from '../../packages/gis/launcher-core/lib/types/common.js'
import { logPath } from '../../packages/session/session-persistence-jsonl/lib/types/format.js'
import { accounting, checkUsage, initializeMatrixBudget, MATRIX_BUDGET, matrixBudget } from './live-accounting.mjs'
import { guardMatrixDatabases, saveMatrixSummary, scan, scanIsolated } from './live-evidence.mjs'
import { isolateLiveHost } from './live-host.mjs'
import { launchMetadata, liveOptions, requireMemoryGrant, visionPolicy } from './live-options.mjs'
import { pinnedNode } from './live-release.mjs'
import { stageV17Fixtures, verifyV17Fixtures } from './v17-fixtures.mjs'
import { serverName as mcpServer } from './v17-mcp-fixture.mjs'

const repo = resolve(import.meta.dirname, '../..')
const runner = 'scripts/gis-authoring/runner.bundle.mjs'
const model = 'deepseek-flash'
const sandbox = 'L1_BWRAP'
const verified = { GIS_E2E_V14: '1', GIS_SANDBOX_MODE: sandbox }
const budgetCap = String(MATRIX_BUDGET.launch)
const physicalPacks = ['foundation', 'vector-data', 'terrain-hydro', 'remote-sensing', 'spatial-analytics',
  'cartography-pro', 'qgis', '3d-pointcloud', 'geodesy-survey', 'photogrammetry', 'ext-engines', 'geoai-dev']
const semanticQa = {
  policy: { allowImageEgress: true, provider: 'deepseek-official', model, maxOutputTokens: 8192, timeoutMs: 90000,
    maxDimension: 3000, maxPixels: 9000000, maxPngBytes: 2000000, maxCostNanoUsd: MATRIX_BUDGET.floor },
  reservationNanoUsd: MATRIX_BUDGET.floor,
}
const commonFlags = ['--enable-tools', '--authorize-memory', '--stage-layout', 'assets']
const extensionId = 'v17-nitrate-screening'
const connectorTool = 'mcp__' + mcpServer + '__inspect'
const connectorPrompt = 'Call ' + connectorTool + ' once with {} and report its result. Stop after the call.'
const workflow = 'gis.workflow.'
const workflowDigests = { graphDigest: 'graph_digest', paramsDigest: 'params_digest',
  assetSnapshotDigest: 'asset_snapshot_digest', budgetDigest: 'budget_digest' }
const cartography = 'map.produce_cartography'
const assetPack = 'v17-content-template'
const surveyTools = { closure: 'survey.adjust_network', photos: 'photo.camera.inspect', cloud: 'pointcloud.io',
  grass: 'gis_ext_grass_gis.run', qgis: 'gis.qgis.inspect' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/u
const packId = name => 'gis-pack-' + name

const journeys = {
  a: {
    covers: ['foundation', 'vector-data', 'terrain-hydro', 'remote-sensing', 'spatial-analytics'],
    flags: ['--pack', 'workbench-all'],
    steps: [
      { prompt: 'Call gis_set_active_tools exactly once with names ["v17_nonexistent_tool"]. Report the diagnostic and stop. Do not retry.', tools: ['gis_set_active_tools'] },
      { prompt: 'Activate spatial.interpolate with gis_set_active_tools. Try the supplied EPSG:3857 interpolation request exactly once to test its metric CRS refusal. Also try vector.reproject on parcels in assets/journey-a/valley-3857.gpkg with targetCrs EPSG:32654 and output runs/v17-refused.gpkg. Report both refusals and stop.', tools: ['spatial.interpolate', 'vector.reproject'] },
      { prompt: 'Use the supplied gis_ext_gdal_ogr.run arguments to reproject the parcels. Then run vector.buffer with input runs/v17-parcels-utm.gpkg, layer parcels, output runs/v17-buffer.gpkg and distance_m 35. Run vector.geometry.measure on that buffered parcels layer with measures ["area","length"], measurementMode planar_projected, unit metre, includePerFeature false and output runs/v17-measure.gpkg.', tools: ['gis_ext_gdal_ogr.run', 'vector.buffer', 'vector.geometry.measure'] },
      { prompt: 'Activate terrain.derive with gis_set_active_tools, then calculate slope from assets/journey-a/dem.tif to runs/v17-slope.tif with vertical_unit_to_metre set to 1. Return the slope raster path.', tools: ['terrain.derive'] },
      { prompt: 'Activate raster.spectral_index with gis_set_active_tools, then compute NDVI using the supplied arguments. Return the index raster path.', tools: ['raster.spectral_index'] },
      { prompt: 'Activate spatial.interpolate with gis_set_active_tools, then interpolate the nitrate stations in EPSG:32654 using the supplied arguments. Report the prediction path and spatial block validation results.', tools: ['spatial.interpolate'] },
    ],
  },
  b: {
    covers: ['geodesy-survey', 'photogrammetry', '3d-pointcloud', 'ext-engines', 'qgis'],
    flags: ['--pack', 'workbench-all'],
    steps: [
      { prompt: 'Run the supplied survey traverse closure check, JPEG camera intake and LAS inspection. Report the closure, camera and point count from the results.', tools: [surveyTools.closure, surveyTools.photos, surveyTools.cloud] },
      { prompt: 'Run the supplied GRASS focal median on the engine control DEM. Inspect the open survey.qgz QGIS Mode B project and report its layers and layout.', tools: [surveyTools.grass, surveyTools.qgis] },
    ],
  },
  c: {
    covers: ['cartography-pro', 'qgis', 'vector-data'],
    flags: ['--pack', 'workbench-all', '--vision-model', model],
    checks: ['inline image WAL', 'valid VLM critique', 'schema-bound single-page revision if proposed',
      'PyQGIS candidate render if proposed', 'deterministic and visual comparison', 'atomic winner publication'],
    steps: [
      { prompt: 'Use assets/journey-c/cartography-context.json and its crowded-label GeoPackage and styles. Produce a single-page PyQGIS map with map.produce_cartography and semanticQa.enabled=true. Preserve the river, transport, parcels and relief for a riverfront visitor map. Enable labels on the crowded point layer. Publish to runs/v17-cartography. The critique is private. Immediately report only selectedBundle and semanticCritiqueSha256 from the receipt and stop without using any additional tools.', tools: [cartography] },
    ],
  },
  d: {
    covers: ['foundation', 'vector-data', 'spatial-analytics'],
    flags: ['--pack', 'scenario-accessibility'],
    checks: ['four approval digests', 'deployment-v1 approval', 'dead owner PID', 'revision and lease fence', 'durable node receipts'],
    steps: [
      { prompt: 'Call gis.asset.list once with {"verify":true}. Report the verified active asset snapshot digest and stop.', tools: ['gis.asset.list'] },
      { prompt: 'Call gis.workflow.create then gis.workflow.validate with the exact supplied workflow. For validate also pass runId from create. Return the run ID and stop.', tools: [workflow + 'create', workflow + 'validate'] },
      { prompt: 'Approve the created run using the exact four digests and current revision and lease from the Host.', tools: [workflow + 'approve'] },
      { prompt: 'Queue approved workflow nodes up to the reproject checkpoint.', tools: [workflow + 'run_node'] },
      { prompt: 'Resume the interrupted run with the observed revision and lease fence.', tools: [workflow + 'control'] },
    ],
  },
  e: {
    covers: ['geoai-dev'],
    flags: ['--pack', 'qgis', '--include-dev', '--authorize-geoai-dev', '--session-2'],
    checks: ['local-authoring trial and signed publication', 'clean Session 2 discovery and execution',
      'lock revoke and EXTENSION_REVOKED', 'snapshot-bound uninstall', 'MCP drain-before-reconnect', 'LiveShare viewer denial'],
    domains: ['packs', 'assets', 'skills', 'extensions', 'connectors', 'grants'],
    steps: [
      { prompt: 'Call gis_extension_author directly to trial and publish a new Python operator. Use extension_id v17-nitrate-screening, version 1.0.0, candidate.kind operator, image_profile cpu, and no parameters. Write the Python source yourself. In run(request), read request["inputs"]["stations.geojson"] with json.load and request["inputs"]["samples.csv"] with csv.DictReader. Match observation station_id to the station feature properties.station_id. Keep nitrate_mg_l at or above screening_limit_mg_l. Write screened.geojson in request["output_dir"] with one point feature per retained observation and properties station_id, date and numeric nitrate_mg_l. Return {value: {retained: <count>}, files: ["screened.geojson"]}. Supply minimal valid inline inputs named stations.geojson and samples.csv with one matched point and one qualifying row. Use gis_extension_author for the trial and approval. Report the publication and stop once the tool returns.', tools: ['gis_extension_author'] },
      { session: 2, prompt: 'Discover the approved v17-nitrate-screening operator with gis_discover_capabilities. Invoke gis_extension_run_operator with its snapshot_id and expected_manifest_sha256, inputs {"stations.geojson":"assets/journey-e/operator-stations.geojson","samples.csv":"assets/journey-e/water-samples.csv"}, params {}, and output_dir runs/v17-screened. Report the verified result and stop.', tools: ['gis_discover_capabilities', 'gis_extension_run_operator'] },
      { prompt: 'Use gis_extension_manage to revoke the exact selected v17-nitrate-screening snapshot.', tools: ['gis_extension_manage'] },
      { prompt: 'Call gis_extension_run_operator exactly once on the revoked v17-nitrate-screening snapshot using the supplied arguments. Report EXTENSION_REVOKED from the actual tool result and stop.', tools: ['gis_extension_run_operator'] },
      { prompt: 'Request uninstall of the exact selected v17-nitrate-screening snapshot using gis_extension_manage.', tools: ['gis_extension_manage'] },
    ],
  },
}

const fail = code => Object.assign(new Error(code), { code })
const within = (root, path) => {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}
const exists = path => lstatSync(path, { throwIfNoEntry: false })
const json = (path, code) => JSON.parse(readPrivate(path, code))
const save = (root, name, value) => createPrivateFile(join(root, name), JSON.stringify(value, null, 2) + '\n')

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (realpathSync(path) !== path) throw fail('MATRIX_DIRECTORY')
  privatePrincipal(path, 'directory', 'MATRIX_DIRECTORY')
}

function planMatrix() {
  const manifest = Object.values(compilePacks(profiles.deferredRemote)).filter(pack => pack.plugins).map(pack => pack.id).sort()
  assert.deepEqual(physicalPacks.map(packId).sort(), manifest, 'PHYSICAL_PACK_MANIFEST')
  const covered = new Set()
  const plans = Object.entries(journeys).map(([key, journey]) => {
    const id = 'journey-' + key
    const flags = [...commonFlags, ...journey.flags]
    const options = liveOptions([...flags, '--stage-data', '/fixtures'])
    requireMemoryGrant('web', options, true)
    const launch = launchMetadata(options.packs, options.authorizeGeoaiDev)
    const covers = journey.covers.map(packId)
    assert(launch.cliProfile === 'gis-core' && new Set(covers).size === covers.length &&
      covers.every(pack => manifest.includes(pack) && launch.mountedPacks.includes(pack)), 'JOURNEY_COVERAGE')
    covers.forEach(pack => covered.add(pack))
    assert(journey.steps.length > 0 && journey.steps.length <= 15 &&
      journey.steps.every(step => step.prompt.trim() && step.tools.length &&
        step.tools.every(tool => /^[a-z][a-z0-9_.]+$/u.test(tool))), 'JOURNEY_STEPS')
    assert.deepEqual(journey.steps.flatMap(step => step.session ?? []), options.session2 ? [2] : [], 'JOURNEY_SESSION_2')
    assert.equal(options.stageLayout, 'assets')
    assert.equal(options.includeDev, key === 'e')
    assert.equal(options.session2, key === 'e')
    assert.equal(options.visionModels.length, key === 'c' ? 1 : 0)
    const vision = visionPolicy({ ...verified, ...(key === 'c' && { GIS_MAP_SEMANTIC_QA: JSON.stringify(semanticQa) }) }, model, options)
    return { id, ...journey, covers, ...launch, flags, ...vision.env }
  })
  assert.deepEqual([...covered].sort(), manifest, 'MATRIX_COVERAGE')
  const quote = accounting({ ...verified, GIS_E2E_BUDGET_CAP: budgetCap }, model)
  assert.deepEqual(MATRIX_BUDGET, { total: 3_000_000_000, floor: 293_601_280, launch: 1_174_405_120 })
  assert.equal(Math.max(quote.rate.input, quote.rate.output) * quote.rate.context, MATRIX_BUDGET.floor)
  assert.equal(quote.budgetCap, 4 * MATRIX_BUDGET.floor)
  return plans
}

function prebuiltRunner() {
  const path = join(repo, runner)
  const info = exists(path)
  if (!info?.isFile() || !info.size || realpathSync(path) !== path) throw fail('PREBUILT_RUNNER_REQUIRED')
  return { path: runner, bytes: info.size }
}

function hasXpra() {
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).some(dir => {
    const path = join(dir, 'xpra')
    try {
      accessSync(path, constants.X_OK)
      return lstatSync(realpathSync(path)).isFile()
    } catch (_unavailable) { return false }
  })
}

function matrixPaths(out, plans) {
  const batch = join(out, 'batch')
  const summary = join(out, 'summary')
  const roots = plans.map(plan => ({ ...plan, root: join(out, plan.id) }))
  const env = { GIS_E2E_MATRIX_DB: join(batch, 'matrix.sqlite'), GIS_RESOURCE_BROKER_DB: join(batch, 'resource.sqlite') }
  return { batch, summary, roots, env }
}

function observedLaunch(plan, launch) {
  for (const key of ['cliProfile', 'selectedPacks', 'mountedPacks', 'packRevision']) {
    assert.deepEqual(launch[key], plan[key], 'MATRIX_LAUNCH_METADATA')
  }
  assert(launch.mode === 'web' && launch.model === model && launch.verified === true && launch.enableTools === true &&
    launch.authorizeMemory === true && launch.session2 === (plan.id === 'journey-e') &&
    launch.semanticQaEnabled === (plan.id === 'journey-c'), 'MATRIX_LAUNCH_GRANTS')
}

function settledBatch(env, roots, attempts) {
  const budget = matrixBudget(env.GIS_E2E_MATRIX_DB)
  let committed = 0
  for (const plan of [...roots.filter(item => exists(item.root)), ...attempts]) {
    if (realpathSync(plan.root) !== plan.root) throw fail('MATRIX_DIRECTORY')
    privatePrincipal(plan.root, 'directory', 'MATRIX_DIRECTORY')
    const { journal, usage, code, signal, timedOut } = json(join(plan.root, 'ledger.json'), 'BUDGET')
    checkUsage(usage, usage?.budgetCap)
    const settledExit = timedOut === undefined || timedOut === false || (plan.attemptId && timedOut === true)
    assert(journal === 'wal' && code === 0 && signal === null && settledExit &&
      (usage.requests > 0 || (plan.attemptId && usage.committed === 0)) &&
      usage.budgetCap >= MATRIX_BUDGET.floor && usage.budgetCap <= MATRIX_BUDGET.launch, 'BUDGET')
    observedLaunch(plan, json(join(plan.root, 'launch.json'), 'MATRIX_LAUNCH_METADATA'))
    assert(json(join(plan.root, 'scan.json'), 'MATRIX_SCAN').hits === 0, 'MATRIX_SCAN')
    if (!plan.attemptId) {
      const result = json(join(plan.root, 'journey-result.json'), 'MATRIX_JOURNEY_INCOMPLETE')
      assert(result.status === 'PASS', 'MATRIX_JOURNEY_INCOMPLETE')
    }
    committed += usage.committed
  }
  assert.equal(committed, budget.committed, 'BUDGET')
  return budget
}

function priorAttempts(directory, roots) {
  if (!exists(directory)) return []
  privateDirectory(directory)
  return readdirSync(directory).sort().map(attemptId => {
    const match = /^(journey-[a-e])-([0-9a-f-]{36})$/u.exec(attemptId)
    const plan = roots.find(item => item.id === match?.[1])
    assert(plan, 'MATRIX_ATTEMPT_ID')
    return { ...plan, attemptId, root: join(directory, attemptId) }
  })
}

function releaseArchives(path, plans) {
  if (!path?.trim()) throw fail('MATRIX_RELEASE_REQUIRED')
  const directory = realpathSync(resolve(path))
  const packs = exists(join(directory, 'balanced')) ? join(directory, 'balanced') : directory
  const names = new Set(['sha256.json', ...plans.flatMap(plan => [...plan.selectedPacks, ...plan.mountedPacks].map(id => id + '.dspack'))])
  if ([...names].some(name => !exists(join(packs, name))?.isFile())) throw fail('MATRIX_RELEASE_PACKS')
  return packs
}

function resultCall(observation, name, predicate = call => call.result?.isError === false) {
  const call = observation.native.toolCalls.find(item => item.name === name && predicate(item))
  if (!call) throw fail('JOURNEY_TOOL_MISSING')
  return call
}

async function reopen(root, path, signal) {
  const workspace = join(root, 'work')
  const file = join(workspace, path)
  const info = lstatSync(file)
  assert(within(workspace, file) && realpathSync(file) === file && info.isFile() && info.nlink === 1 &&
    info.size > 0 && info.size <= 32 * 2 ** 20, 'JOURNEY_ARTIFACT')
  const { reopenArtifact } = await import('./readback-reopen.mjs')
  return reopenArtifact(workspace, { path, sha256: sha(await readFile(file, { signal })), sizeBytes: info.size }, signal)
}

async function vectorAndSurvey(plan, { turn, snap, signal }, findings) {
  const isA = plan.id === 'journey-a'
  const args = new Map()
  if (isA) {
    const assets = join(plan.root, 'work/assets/journey-a')
    const readFixture = async name => JSON.parse(await readFile(join(assets, name), { encoding: 'utf8', signal }))
    const [{ reproject, interpolation }, spectral] = await Promise.all([readFixture('journey.json'), readFixture('spectral-requests.json')])
    args.set(1, { ...interpolation, input: 'assets/journey-a/valley-3857.gpkg', crs: 'EPSG:3857', outputDir: 'runs/v17-refused-interpolation' })
    args.set(2, reproject)
    args.set(4, spectral.ndvi.arguments)
    args.set(5, interpolation)
  }
  for (const [index, step] of plan.steps.entries()) {
    const observed = await turn(step.prompt + (args.has(index) ? ' Tool arguments ' + JSON.stringify(args.get(index)) : ''))
    if (isA && index === 0) {
      const calls = observed.native.toolCalls
      const diagnostic = resultCall(observed, 'gis_set_active_tools', call => Boolean(call.result))
      assert(calls.length === 1 && isDeepStrictEqual(diagnostic.arguments?.names, ['v17_nonexistent_tool']) &&
        diagnostic.result.receipt?.status === 'UNAVAILABLE' &&
        isDeepStrictEqual(diagnostic.result.receipt.unavailableTools, [{ name: 'v17_nonexistent_tool', reason: 'UNKNOWN_TOOL_NAME' }]) &&
        isDeepStrictEqual(diagnostic.result.receipt.suggestedPacks, []), 'ACTIVATION_LOOP')
      findings.activation = diagnostic.result
    } else if (isA && index === 1) {
      const metric = resultCall(observed, 'spatial.interpolate', call => call.result?.isError === true &&
        call.result.code === 'INTERPOLATION_PARAMETER' && isDeepStrictEqual(call.arguments, args.get(index)))
      const refused = resultCall(observed, 'vector.reproject', call => call.result?.isError === true &&
        /CRS/u.test(call.result.code ?? '') && call.arguments?.targetCrs === 'EPSG:32654' &&
        call.arguments?.input === 'assets/journey-a/valley-3857.gpkg' && call.arguments?.output === 'runs/v17-refused.gpkg')
      assert(!['v17-refused.gpkg', 'v17-refused-interpolation'].some(name =>
        exists(join(plan.root, 'work/runs', name))), 'CRS_REFUSAL_WROTE_OUTPUT')
      findings.metricRefusal = metric.result
      findings.refusal = refused.result
    } else {
      for (const name of step.tools) resultCall(observed, name)
    }
    await snap('answer-' + (index + 1))
  }
  if (isA) {
    for (const name of ['parcels-utm', 'buffer', 'measure']) {
      const data = await reopen(plan.root, 'runs/v17-' + name + '.gpkg', signal)
      assert(data.epsg === 32654 && data.features > 0 && Number.isFinite(data.area) && data.area > 0 &&
        data.rowsTruncated === false, 'VECTOR_READBACK')
      findings[name] = data
    }
    const { measure, buffer, 'parcels-utm': parcels } = findings
    assert(parcels.features === buffer.features && buffer.features === measure.features &&
      buffer.area > parcels.area && measure.rows.every(({ attributes }) =>
        [attributes.area_m2, attributes.perimeter_m].every(value => Number.isFinite(value) && value > 0)), 'MEASUREMENT_READBACK')
    const totals = measure.rows.reduce(({ area, perimeter }, { attributes }) =>
      ({ area: area + attributes.area_m2, perimeter: perimeter + attributes.perimeter_m }), { area: 0, perimeter: 0 })
    assert(Math.abs(totals.area - measure.area) < measure.area * 1e-9, 'MEASUREMENT_READBACK')
    findings.measurementTotals = totals
    const slope = await reopen(plan.root, 'runs/v17-slope.tif', signal)
    const ndvi = await reopen(plan.root, 'runs/ndvi/ndvi.tif', signal)
    const prediction = await reopen(plan.root, 'runs/v17-interpolation/prediction.tif', signal)
    for (const [raster, code] of [[slope, 'DEM_READBACK'], [ndvi, 'SPECTRAL_READBACK'], [prediction, 'INTERPOLATION_READBACK']]) {
      const stats = raster.stats?.[0]
      assert(raster.epsg === 32654 && raster.width > 0 && raster.height > 0 && raster.bands === 1 &&
        stats?.valid > 0 && [stats.minimum, stats.maximum, stats.mean].every(Number.isFinite) &&
        stats.maximum > stats.minimum, code)
    }
    findings.slope = slope
    findings.ndvi = ndvi
    const validation = await reopen(plan.root, 'runs/v17-interpolation/validation.json', signal)
    assert(validation.scheme === 'spatial_block' && validation.metrics?.predicted_count > 0 &&
      Number.isFinite(validation.metrics.rmse), 'INTERPOLATION_READBACK')
    findings.interpolation = { prediction, validation }
  }
}

async function surveyRequests(source) {
  const prefix = 'assets/journey-b/'
  const read = async file => JSON.parse(await readFile(join(source, 'journey-b', file), 'utf8'))
  const { survey, photogrammetry, pointCloud, extEngine } = await read('journey.json')
  const { exifIntake } = await read(photogrammetry)
  return {
    [surveyTools.closure]: { composite: { inputs: [prefix + survey.traverse], output: 'runs/v17-closure.json', options: survey.options } },
    [surveyTools.photos]: exifIntake.arguments,
    [surveyTools.cloud]: { operation: 'inspect', input: prefix + pointCloud, output_dir: 'runs/v17-cloud' },
    [surveyTools.grass]: extEngine,
    [surveyTools.qgis]: {},
  }
}

async function surveyConfig(workspaceRoot, manifest, requests) {
  const fixtureHash = path => {
    const file = manifest.files.find(file => 'assets/' + file.path === path)
    assert(file, 'SURVEY_FIXTURE_PATH')
    return file.sha256
  }
  const hostHash = async path => sha(await readFile(path))
  const backendPath = realpathSync(process.env.GIS_GAMA_BINARY ?? '/usr/bin/gama-local')
  const { 'survey-adjustment': { backendSha256 } } = JSON.parse(await readFile(join(import.meta.dirname, 'g5-inputs.json'), 'utf8'))
  assert.equal(await hostHash(backendPath), backendSha256, 'SURVEY_GAMA_PIN')
  const [path] = requests[surveyTools.closure].composite.inputs
  const { input } = requests[surveyTools.grass]
  const executable = '/usr/bin/exiftool'
  const grassBinaries = { grass: '/usr/bin/grass', region: 'g.region', projection: 'g.proj', environment: 'g.gisenv',
    import: 'r.in.gdal', neighbors: 'r.neighbors', export: 'r.out.gdal' }
  const backendHashes = Object.fromEntries(await Promise.all(Object.entries(grassBinaries).map(async ([key, file]) =>
    [key, await hostHash(isAbsolute(file) ? file : join('/usr/lib64/grass84/bin', file))])))
  return {
    'gis-survey-adjustment': { workspaceRoot, backendPath, backendSha256, inputs: [{
      path, sha256: fixtureHash(path), source: 'Synthetic Mizunoki traverse', sourceVersion: 'V17', license: 'CC0-1.0',
      verticalDatum: 'Synthetic local elevation in metres', heightType: 'LOCAL',
    }] },
    'gis-photo-camera': { workspaceRoot, python: '/usr/bin/python3', executable, executableSha256: await hostHash(executable),
      backendVersion: '13.50' },
    'gis-pointcloud-io': { workspaceRoot, python: '/usr/bin/python3', pdalBinary: '/usr/bin/pdal',
      maxFileBytes: 2 ** 24, maxPoints: 100000, maxOutputBytes: 2 ** 24, timeoutMs: 30000 },
    'gis-ext-grass-gis': { workspaceRoot, backendHashes,
      datasets: [{ path: input, sha256: fixtureHash(input), source: 'Synthetic GRASS median control DEM' }] },
    'gis-qgis-studio': { trustedRoots: [workspaceRoot] },
  }
}

async function surveyJourney(plan, { turn, snap, signal }, findings, requests, expected) {
  const receipts = {}
  for (const [index, step] of plan.steps.entries()) {
    const calls = step.tools.map(name => ({ name, arguments: requests[name] }))
    const deferred = step.tools.filter(name => name !== surveyTools.qgis)
    const observed = await turn('First call gis_set_active_tools with ' + JSON.stringify({ names: deferred }) +
      '. The QGIS inspect tool, when requested, is already active. ' + step.prompt +
      ' Invoke each tool with its exact arguments: ' + JSON.stringify(calls))
    for (const { name, arguments: args } of calls) {
      const { result } = resultCall(observed, name, call => call.result?.isError === false && isDeepStrictEqual(call.arguments, args))
      receipts[name] = result.receipt
    }
    await snap('answer-' + (index + 1))
  }
  const workspace = join(plan.root, 'work')
  const artifactHash = async path => sha(await readFile(join(workspace, path), { signal }))
  const close = (actual, target, tolerance = 1e-8) => Number.isFinite(actual) && Math.abs(actual - target) <= tolerance
  const closurePath = requests[surveyTools.closure].composite.output
  const closure = await reopen(plan.root, closurePath, signal)
  const survey = receipts[surveyTools.closure]
  assert(survey?.composite === 'closure' && survey.qc?.readbackPassed === true &&
    survey.output?.path === closurePath && survey.output.sha256 === await artifactHash(closurePath) &&
    isDeepStrictEqual(closure, survey.readback) && Object.entries(expected.closure).every(([key, value]) =>
      close(closure[key], value)), 'SURVEY_TRAVERSE_READBACK')
  const photos = receipts[surveyTools.photos]
  assert(photos?.detail === 'intake' && photos.backend?.name === 'ExifTool' &&
    photos.images?.length === expected.photos && expected.photoObservations.every(observation => photos.images.some(photo =>
      photo.image_id === observation.id && photo.source?.sha256 === observation.sha256 &&
      photo.width_px === observation.width && photo.height_px === observation.height && photo.make === observation.make &&
      photo.model === observation.model && close(photo.gps_latitude, observation.latitude, 1e-6) &&
      close(photo.gps_longitude, observation.longitude, 1e-6))), 'PHOTO_EXIF_READBACK')
  const cloud = receipts[surveyTools.cloud]
  assert(cloud?.qc?.status === 'PASS' && cloud.input?.sha256 === expected.cloud.sha256 && cloud.input.point_count === expected.cloud.points &&
    cloud.input.bounds?.length === 4 && cloud.input.bounds.every((value, index) => close(value, expected.cloud.bounds[index])) &&
    /["']32654["']/u.test(cloud.input.crs), 'POINTCLOUD_READBACK')
  const grass = receipts[surveyTools.grass]
  const filtered = 'runs/' + requests[surveyTools.grass].outputDir + '/filtered.tif'
  const raster = await reopen(plan.root, filtered, signal)
  const { region, medianMean } = expected.grass
  assert(grass?.qc === 'PASS' && grass.output === filtered && grass.outputSha256 === await artifactHash(filtered) &&
    raster.epsg === 26918 && raster.bands === 1 && raster.width === region.cols && raster.height === region.rows &&
    raster.cells === grass.validCells && raster.cells === region.cols * region.rows &&
    isDeepStrictEqual(raster.bounds, [region.west, region.south, region.east, region.north]) &&
    close(raster.stats[0].mean, medianMean, 1e-5), 'GRASS_READBACK')
  const project = receipts[surveyTools.qgis]
  const layout = project?.layouts?.[0]
  const frame = layout?.frames?.[0]
  assert(project?.project?.path === expected.project.path && project.project.sha256 === expected.project.sha256 &&
    project.project.crs === expected.project.crs && project.project.title === expected.project.title &&
    isDeepStrictEqual(project.layers.map(layer => layer.name).sort(), expected.project.layers) &&
    project.layouts.length === 1 && layout.name === expected.project.layout && layout.pages.length === expected.project.pages &&
    frame?.frameId === expected.project.frame && frame.layerIds.length === expected.project.layers.length, 'QGIS_MODE_B')
  findings.modeA = hasXpra() ? { status: 'UNVERIFIED', reason: 'XPRA_PRESENT_MODE_A_NOT_EXERCISED' }
    : { status: 'LIMITED', reason: 'XPRA_NOT_ON_PATH' }
  findings.modeB = { status: 'PASS', ...expected.project }
  findings.readback = { closure, photos: expected.photoObservations, cloud: expected.cloud, grass: raster }
  findings.receipts = receipts
}

function cartographyConfig(root) {
  return { 'gis-map-production': {
    trustedRoots: [join(root, 'work')], python: '/usr/bin/python3', cartography: true,
    qgisPrefix: '/usr', qgisVersion: '3.44.12-Solothurn', maxFileBytes: 2 ** 24, maxZones: 16,
    maxOutputBytes: 2 ** 23, memoryBytes: 2 ** 30, timeoutMs: 120000,
  } }
}

function cartographyRequest(context) {
  const assets = 'assets/journey-c/'
  const layers = context.mapLayers.map(({ id, title, dataset, layer }) => ({
    id, title, source: assets + dataset, layerName: layer,
    ...(id === 'poi' && { labels: context.labeling.portablePipeline }),
  }))
  layers.push({ id: 'relief', title: 'Hillshade', source: assets + context.backdrop })
  const single = (id, geometry, symbol) => ({ id, kind: 'single', geometry, symbol })
  const palette = { cultivated: '#f2e3ab', orchard: '#ccd68f', settlement: '#e6bb9f', woodland: '#a1bc8c' }
  return {
    layers,
    styles: [
      single('poi', 'point', { color: '#983c44', stroke: '#fff7e5', size: 2.35 }),
      single('roads', 'line', { color: '#724c38', size: 0.45 }),
      single('hydrology', 'polygon', { color: '#64afcc', stroke: '#276781' }),
      { id: 'parcels', geometry: 'polygon', kind: 'categorized', field: 'landuse',
        categories: Object.entries(palette).map(([value, color]) => ({ value, label: value, symbol: { color, stroke: '#847653' } })) },
      single('contours', 'line', { color: '#a17c55', size: 0.14 }),
    ],
    layout: {
      page: { width: 350, height: 220, dpi: 110 },
      frames: [{ id: 'main', role: 'primary', layers: layers.map(row => row.id), crs: context.crs,
        extent: context.printExtent, x: 10, y: 28, width: 245, height: 180 }],
      title: { x: 10, y: 8, width: 244, height: 14, text: 'Mizunoki Valley | Riverfront visitor guide', fontSize: 8 },
      legend: { x: 262, y: 28, width: 86, height: 116, title: 'Visitor map' },
      scaleBar: { x: 262, y: 154, width: 85, height: 22 },
      // The compact navigation block crowds the last scale interval.
      northArrow: { x: 304, y: 152, width: 18, height: 22 },
    },
    semanticQa: { enabled: true }, output: 'runs/v17-cartography',
  }
}

async function cartographyJourney(plan, { turn, snap, signal }, findings, scratch) {
  const checked = await verifyV17Fixtures(join(plan.root, 'work/assets'))
  const context = JSON.parse(await readFile(join(plan.root, 'work/assets/journey-c/cartography-context.json'), 'utf8'))
  const request = cartographyRequest(context)
  const { output } = request
  const observed = await turn('First activate map.produce_cartography via gis_set_active_tools with names ["map.produce_cartography"]. ' +
    plan.steps[0].prompt + ' Call the production tool once with exactly these arguments. Do not retry or modify the files. ' +
    JSON.stringify(request))
  const call = resultCall(observed, cartography, call => call.result?.isError === false &&
    call.arguments?.output === output && call.arguments?.semanticQa?.enabled === true)
  const receipt = call.result.receipt
  const { manifest } = receipt
  const evidence = selected => manifest[selected + 'Evidence']
  const winner = manifest.selectedBundle
  assert(['baseline', 'candidate'].includes(winner) && digest.test(manifest.semanticCritiqueSha256 ?? '') &&
    manifest.baselineEvidence && !manifest.semanticQaSkippedReason,
    'CARTOGRAPHY_CRITIQUE')
  const published = join(plan.root, 'work', output)
  const preview = await readFile(join(published, 'layout.png'), { signal })
  assert(manifest.candidateEvidence && manifest.frameCount === 1 && manifest.pages.length === 0, 'CARTOGRAPHY_CANDIDATE')
  const captures = readdirSync(scratch).filter(name => /^gis-map-comparison-[a-zA-Z0-9]{6}$/u.test(name))
  assert.equal(captures.length, 1, 'CARTOGRAPHY_COMPARISON')
  const capture = join(scratch, captures[0])
  privatePrincipal(capture, 'directory', 'CARTOGRAPHY_COMPARISON')
  for (const [prefix, selected] of [['before', 'baseline'], ['after', 'candidate']]) {
    for (const ext of ['png', 'qpt']) {
      const name = prefix + '.' + ext
      const path = join(capture, name)
      privatePrincipal(path, 'file', 'CARTOGRAPHY_COMPARISON')
      const entry = evidence(selected).files.find(file => file.file === 'layout.' + ext)
      assert(entry?.bytes > 0 && entry.bytes <= 16 * 2 ** 20 && lstatSync(path).size === entry.bytes, 'CARTOGRAPHY_SIZE')
      const data = await readFile(path, { signal })
      assert.equal(sha(data), entry.sha256, 'CARTOGRAPHY_COMPARISON_DIGEST')
      if (ext === 'png') assert.equal(sha(data), evidence(selected).preview.sha256, 'CARTOGRAPHY_PREVIEW_CAPTURE')
      createPrivateFile(join(plan.root, name), data)
    }
  }
  const baseline = readFileSync(join(plan.root, 'before.png'))
  const revision = json(join(capture, 'revision.json'), 'CARTOGRAPHY_REVISION')
  save(plan.root, 'revision.json', revision)
  const persisted = await readFile(join(published, 'production.json'), { signal })
  assert.deepEqual(JSON.parse(persisted), manifest, 'CARTOGRAPHY_PUBLISHED_MANIFEST')
  assert.deepEqual(manifest.files, evidence(winner).files, 'CARTOGRAPHY_WINNER')
  assert.deepEqual(readdirSync(published).sort(), [...manifest.requiredFiles, 'production.json', 'receipt.json'].sort(),
    'CARTOGRAPHY_WINNER_FILES')
  const diff = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
from PIL import Image, ImageChops
import json
a, b = [Image.open(name).convert('RGB') for name in ('before.png', 'after.png')]
assert a.size == b.size
delta = ImageChops.difference(a, b)
r, g, b = delta.split()
changed = a.width * a.height - ImageChops.lighter(ImageChops.lighter(r, g), b).histogram()[0]
print(json.dumps(dict(width=a.width, height=a.height, changedPixels=changed, bounds=delta.getbbox())))
`], { cwd: plan.root, encoding: 'utf8', env: {}, timeout: 15000 })
  assert.equal(diff.status, 0, 'CARTOGRAPHY_DIFF')
  for (const { file: name, sha256, bytes } of evidence(winner).files) {
    const file = join(published, name)
    assert(within(published, file) && realpathSync(file) === file && lstatSync(file).size === bytes &&
      sha(await readFile(file, { signal })) === sha256, 'CARTOGRAPHY_PUBLISHED_FILE')
  }
  const session = observed.reply.sessionId
  const path = logPath(join(plan.root, 'home', 'sessions'), join(plan.root, 'work'), session, 'none')
  const events = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  const semantic = events.filter(event => event.type === 'map/semantic-qa' && event.data.callId === receipt.callId)
  const [input, result] = semantic.map(event => event.data)
  assert(input?.kind === 'input' && input.png.sha256 === sha(baseline) && result?.kind === 'result' &&
    result.semanticCritique.trim() && sha(result.semanticCritique) === manifest.semanticCritiqueSha256, 'CARTOGRAPHY_SESSION_AUDIT')
  findings.cartography = {
    critique: { sha256: result.sha256, baselineSha256: input.png.sha256, session },
    fixture: checked.journeys.c, revision: 'rendered',
    comparison: { baseline: manifest.baselineEvidence, candidate: manifest.candidateEvidence, winner, diff: JSON.parse(diff.stdout) },
    publication: { path: output, manifestSha256: sha(persisted), previewSha256: sha(preview) },
  }
  await snap('cartography')
}

function workflowEvidence(path, runId) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=250; BEGIN')
    const { user_version: schemaVersion } = db.prepare('PRAGMA user_version').get()
    const run = db.prepare('SELECT * FROM workflow_runs WHERE run_id=?').get(runId)
    const nodes = db.prepare(`SELECT node_id,revision,state,attempt,verified,receipt_digest,outputs_json
      FROM workflow_nodes WHERE run_id=?`).all(runId)
    const receipts = db.prepare(`SELECT execution_seq,step_id,revision,attempt,tool_name,step_status,dag_digest,
      receipt_digest,upstream_receipt_digests_json,output_artifacts_json,metadata_json
      FROM workflow_step_receipts WHERE run_id=? ORDER BY execution_seq`).all(runId)
    return { schemaVersion, run, nodes, receipts }
  } finally { db.close() }
}

async function waitWorkflow(path, runId, state, signal, leaseGeneration) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  while (true) {
    deadline.throwIfAborted()
    const snapshot = workflowEvidence(path, runId)
    if (snapshot.run?.state === state && snapshot.run.lease_generation === leaseGeneration) return snapshot
    if (snapshot.run?.error_json || ['failed', 'quarantined', 'cancelled'].includes(snapshot.run?.state)) {
      throw fail('WORKFLOW_EXECUTION')
    }
    await delay(100, undefined, { signal: deadline })
  }
}

function simulateDeadOwner(path, snapshot) {
  // Buffer has workspace side effects. Simulate loss of the owner before its dispatch.
  const exited = spawnSync(process.execPath, ['--eval', ''], { env: {}, stdio: 'ignore' })
  assert.equal(exited.status, 0, 'WORKFLOW_DEAD_PID')
  assert.throws(() => process.kill(exited.pid, 0), { code: 'ESRCH' })
  const { run } = snapshot
  const owner = 'host:' + exited.pid + ':' + randomUUID()
  const db = new DatabaseSync(path)
  try {
    db.exec('BEGIN IMMEDIATE')
    const swapped = db.prepare(`UPDATE workflow_runs SET owner_id=?,state='running',lease_generation=lease_generation+1
      WHERE run_id=? AND revision=? AND lease_generation=? AND state='ready' AND approval_id=? AND owner_id=?`)
      .run(owner, run.run_id, run.revision, run.lease_generation, run.approval_id, run.owner_id)
    const buffer = db.prepare(`SELECT state,attempt FROM workflow_nodes WHERE run_id=? AND node_id='buffer' AND revision=?`)
      .get(run.run_id, run.revision)
    assert(swapped.changes === 1 && buffer?.state === 'pending' && buffer.attempt === 0, 'WORKFLOW_SIMULATION_CAS')
    db.exec('COMMIT')
  } finally { db.close() }
  return { pid: exited.pid, pidProbe: 'ESRCH', owner, expectedRevision: run.revision, expectedLeaseGeneration: run.lease_generation + 1 }
}

function checkWorkflowDigests(run, digests) {
  for (const [key, column] of Object.entries(workflowDigests)) assert.equal(run[column], digests[key], 'WORKFLOW_DIGESTS')
}

function workflowTool(observation, name, args) {
  const calls = observation.native.toolCalls.filter(call => call.name === name)
  const [call] = calls
  const receipt = call?.result?.receipt
  assert(calls.length === 1 && call.result?.isError === false && receipt?.success === true &&
    receipt.callId === call.toolCallId && receipt.sessionId === observation.reply.sessionId &&
    isDeepStrictEqual(call.arguments, args), 'WORKFLOW_TOOL_RESULT')
  return receipt
}

async function workflowJourney(plan, { turn, snap, signal }, findings, releaseDigest, expectedParcels) {
  const path = join(plan.root, 'home', 'gis-workflow.sqlite')
  const fixture = JSON.parse(await readFile(join(plan.root, 'work', 'assets/journey-d/workflow-assets.json'), 'utf8'))
  const assets = workflowTool(await turn(plan.steps[0].prompt), 'gis.asset.list', { verify: true })
  assert(assets.integrityVerified === true && digest.test(assets.assetSnapshotDigest), 'WORKFLOW_ASSET_SNAPSHOT')
  fixture.assetSnapshotDigest = assets.assetSnapshotDigest
  const draftArgs = { workflow: fixture }
  const draft = await turn(plan.steps[1].prompt + ' Create arguments: ' + JSON.stringify(draftArgs))
  const created = workflowTool(draft, workflow + 'create', draftArgs).readback
  const { runId } = created
  assert(typeof runId === 'string' && created.revision === 1 && created.leaseGeneration === 0 &&
    created.state === 'awaiting_approval', 'WORKFLOW_DRAFT')
  const validated = workflowTool(draft, workflow + 'validate', { ...draftArgs, runId }).readback
  const four = Object.keys(workflowDigests)
  const digests = Object.fromEntries(four.map(key => [key, created[key]]))
  assert(four.every(key => digest.test(digests[key] ?? '') && validated[key] === digests[key]) &&
    digests.assetSnapshotDigest === fixture.assetSnapshotDigest, 'WORKFLOW_DIGESTS')
  const before = workflowEvidence(path, runId)
  assert(before.schemaVersion === 4 && before.run.state === 'awaiting_approval' && before.run.approval_id === null &&
    before.nodes.length === fixture.nodes.length && before.receipts.length === 0, 'WORKFLOW_PERSISTED_DRAFT')
  checkWorkflowDigests(before.run, digests)
  const approvalArgs = { runId, expectedRevision: created.revision, expectedLeaseGeneration: created.leaseGeneration, ...digests }
  const approved = await turn(plan.steps[2].prompt + ' Call gis.workflow.approve once with ' + JSON.stringify(approvalArgs) + ' and stop.',
    { approval: 'allow' })
  workflowTool(approved, workflow + 'approve', approvalArgs)
  let snapshot = await waitWorkflow(path, runId, 'ready', signal, created.leaseGeneration)
  assert(digest.test(releaseDigest), 'WORKFLOW_DEPLOYMENT')
  const deployment = { packRevision: plan.packRevision, bundleVersion: profiles.version, releaseDigest }
  const binding = /^deployment-v1:([a-f0-9]{64}):[a-f0-9-]{36}$/u.exec(snapshot.run.approval_id ?? '')
  assert(binding?.[1] === sha(JSON.stringify(deployment)) && snapshot.run.approved_by === 'session-operator', 'WORKFLOW_DEPLOYMENT')
  checkWorkflowDigests(snapshot.run, digests)
  for (const nodeId of ['parcels', 'reproject']) {
    const args = { runId, nodeId, expectedRevision: snapshot.run.revision, expectedLeaseGeneration: snapshot.run.lease_generation }
    const executed = await turn('Call gis.workflow.run_node exactly once with ' + JSON.stringify(args) + ' and stop.')
    assert.equal(workflowTool(executed, workflow + 'run_node', args).readback.queued, true, 'WORKFLOW_QUEUE')
    snapshot = await waitWorkflow(path, runId, 'ready', signal, args.expectedLeaseGeneration + 1)
    assert(snapshot.nodes.some(node => node.node_id === nodeId && node.verified === 1 && node.attempt === 1), 'WORKFLOW_CHECKPOINT')
  }
  assert.deepEqual(snapshot.receipts.map(receipt => receipt.step_id), ['parcels', 'reproject'], 'WORKFLOW_CHECKPOINT')
  assert(!exists(join(plan.root, 'work', fixture.nodes[2].params.output)), 'WORKFLOW_EARLY_DISPATCH')
  const dead = simulateDeadOwner(path, snapshot)
  const interrupted = workflowEvidence(path, runId)
  assert(interrupted.run.state === 'running' && interrupted.run.owner_id === dead.owner &&
    interrupted.run.lease_generation === dead.expectedLeaseGeneration &&
    isDeepStrictEqual(interrupted.nodes, snapshot.nodes) && isDeepStrictEqual(interrupted.receipts, snapshot.receipts),
    'WORKFLOW_SIMULATION_CAS')
  const args = { action: 'resume', runId, expectedRevision: dead.expectedRevision, expectedLeaseGeneration: dead.expectedLeaseGeneration }
  const resumed = await turn(plan.steps[4].prompt + ' Call gis.workflow.control once with ' + JSON.stringify(args) + ' and stop.')
  assert.equal(workflowTool(resumed, workflow + 'control', args).readback.queued, true, 'WORKFLOW_QUEUE')
  const final = await waitWorkflow(path, runId, 'completed', signal, dead.expectedLeaseGeneration + 1)
  const hostPid = json(join(plan.root, 'auth.json'), 'WORKFLOW_HOST').pid
  checkWorkflowDigests(final.run, digests)
  assert(final.run.approval_id === snapshot.run.approval_id && final.run.revision === dead.expectedRevision &&
    final.schemaVersion === 4 && final.run.error_json === null && final.run.owner_id === snapshot.run.owner_id &&
    final.run.owner_id.startsWith(`host:${hostPid}:`) && final.run.owner_id !== dead.owner &&
    isDeepStrictEqual(final.receipts.slice(0, snapshot.receipts.length), snapshot.receipts), 'WORKFLOW_RECOVERY')
  assert.deepEqual(final.receipts.map(receipt => receipt.step_id), fixture.nodes.map(node => node.nodeId), 'WORKFLOW_DISPATCH_COUNT')
  const vectors = {}
  for (const [index, receipt] of final.receipts.entries()) {
    const fixtureNode = fixture.nodes[index]
    const node = final.nodes.find(item => item.node_id === receipt.step_id)
    const metadata = JSON.parse(receipt.metadata_json)
    const parents = index === 0 ? [] : [final.receipts[index - 1].receipt_digest]
    assert(receipt.execution_seq === index + 1 && receipt.revision === 1 && receipt.attempt === 1 &&
      receipt.step_status === 'completed' && receipt.dag_digest === digests.graphDigest &&
      receipt.tool_name === (fixtureNode.toolName ?? null) && digest.test(receipt.receipt_digest) &&
      isDeepStrictEqual(JSON.parse(receipt.upstream_receipt_digests_json), parents) &&
      isDeepStrictEqual(metadata.assetSnapshotDigests, [digests.assetSnapshotDigest]) &&
      metadata.leaseGeneration === (index < 2 ? index + 1 : final.run.lease_generation) &&
      node?.state === 'completed' && node.revision === 1 && node.attempt === 1 && node.verified === 1 &&
      node.receipt_digest === receipt.receipt_digest, 'WORKFLOW_DISPATCH_COUNT')
    if (fixtureNode.kind !== 'tool') continue
    const artifact = JSON.parse(receipt.output_artifacts_json).find(item => item.path === fixtureNode.params.output)
    assert(artifact && digest.test(artifact.sha256) && artifact.sizeBytes > 0, 'WORKFLOW_ARTIFACT_RECEIPT')
    const { reopenArtifact } = await import('./readback-reopen.mjs')
    const { epsg, features, area, format, schema } = await reopenArtifact(join(plan.root, 'work'), artifact, signal)
    assert(epsg === 32654 && features === expectedParcels && Number.isFinite(area) && area > 0 && format === 'GPKG', 'WORKFLOW_READBACK')
    vectors[receipt.step_id] = { ...artifact, epsg, features, area, fields: schema.map(field => field.name) }
  }
  assert(vectors.buffer.area > vectors.reproject.area && vectors.measure.area === vectors.buffer.area &&
    ['area_m2', 'perimeter_m'].every(field => vectors.measure.fields.includes(field)), 'WORKFLOW_READBACK')
  findings.recovery = { runId, schemaVersion: final.schemaVersion, simulation: dead, digests, deployment,
    deploymentApproval: final.run.approval_id, checkpoint: { revision: snapshot.run.revision,
      leaseGeneration: snapshot.run.lease_generation, completedSteps: snapshot.receipts.length },
    recoveredOwner: final.run.owner_id, resultingLeaseGeneration: final.run.lease_generation,
    nodes: final.nodes, receipts: final.receipts, vectors }
  await snap('recovered')
}

const domainButtons = {
  packs: /^(部署包与内置目录|Packs & built-in catalog)$/u,
  assets: /^(热插拔资产|Hot-swappable assets)$/u,
  skills: /^(工作区技能|Workspace skills)$/u,
  extensions: /^(自编开发扩展|Self-authored dev extensions)$/u,
  connectors: /^(MCP 连接器|MCP connectors)$/u,
  grants: /^(会话授权|Session grants)$/u,
}

async function activateAsset(pane, page) {
  await pane.getByRole('button', { name: /^(打开资产标签页|Open Assets tab)$/u }).click()
  const assets = page.getByTestId('gis-assets')
  const snapshot = assets.locator('code').first()
  await snapshot.waitFor()
  const before = await snapshot.innerText()
  await assets.locator('summary').filter({ hasText: /^(安装资产包|Install pack)$/u }).click()
  const form = assets.locator('form:has(select)')
  const input = name => form.locator('label').filter({ hasText: name }).locator('input')
  await input(/包 ID|Pack ID/u).fill(assetPack)
  await input(/版本|Version/u).fill('1.0.0')
  await form.locator('select').selectOption('template')
  await input(/导入子目录|Import subdirectory/u).fill(assetPack)
  await form.locator('textarea').fill('operator-task.json')
  await form.getByRole('button', { name: /^(安装资产包|Install pack)$/u }).click()
  const row = assets.getByRole('listitem').filter({ has: page.getByText(assetPack, { exact: true }) })
  await row.getByRole('button', { name: /^(激活|Activate)$/u }).click()
  await row.getByRole('button', { name: /^(停用|Deactivate)$/u }).waitFor()
  const active = await snapshot.innerText()
  assert(digest.test(before) && digest.test(active) && active !== before, 'CONTENT_ASSET_SNAPSHOT')
  await assets.getByRole('button', { name: /^(校验完整性|Verify integrity)$/u }).click()
  await assets.getByRole('status').filter({ hasText: active }).waitFor()
  await row.getByRole('button', { name: /^(停用|Deactivate)$/u }).click()
  await row.getByRole('button', { name: /^(激活|Activate)$/u }).waitFor()
  const deactivated = await snapshot.innerText()
  assert(digest.test(deactivated) && deactivated !== active, 'CONTENT_ASSET_DEACTIVATION')
  return { before, active, deactivated }
}

async function viewerDenial() {
  const [{ Context }, { default: Registry }, { default: RemoteAccess }, { default: Gateway }, { Peer },
    { SessionStore }, { apply }, { shareViewerPrincipal }] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-typert-registry'),
    import('@deepseek-ai/dsh-api-remote-access'),
    import('@deepseek-ai/dsh-api-gateway'),
    import('@deepseek-ai/dsh-client-connection'),
    import('@deepseek-ai/dsh-session'),
    import('@deepseek-ai/dsh-gis-content-center'),
    import('../../packages/experimental/liveshare/lib/types/host/viewer-principal.js'),
  ])
  const ctx = new Context()
  const sessionId = 'matrix-viewer-control'
  try {
    for (const plugin of [Registry, RemoteAccess, Gateway, SessionStore, { apply }]) await ctx.plugin(plugin)
    ctx.sessions.create(sessionId, { meta: { cwd: repo } })
    const owner = new Peer(ctx, { principal: { kind: 'owner' } })
    const viewer = new Peer(ctx, { principal: shareViewerPrincipal('matrix-share', {
      providerId: 'local', tenantId: 'matrix', subjectId: 'viewer',
    }) })
    const invoke = peer => ctx.typertGateway.invoke({ peer, namespace: 'gisContentCenter', method: 'listContent', args: { sessionId } })
    await invoke(owner)
    await assert.rejects(() => invoke(viewer), { code: 'remote-access/denied' })
    return { status: 'PASS', scope: 'local-host-gateway', principal: 'share-viewer', code: 'remote-access/denied' }
  } finally { await ctx.fiber.dispose() }
}

function connectorFixture(scratch, runtime) {
  const barrier = join(scratch, 'connector')
  const hostPatch = join(scratch, 'connector.patch.yml')
  mkdirSync(barrier, { mode: 0o700 })
  createPrivateFile(join(barrier, 'mode'), 'ready')
  save(scratch, 'connector.patch.yml', [{ insert: [{ id: 'v17-matrix-mcp',
    name: new URL('./v17-mcp-fixture.mjs', import.meta.url).href, config: { runtime, barrier },
  }] }])
  return { barrier, hostPatch }
}

async function connectorDrain(pane, section, { page, turn, snap, signal }, barrier) {
  const row = section.getByRole('listitem').filter({ has: page.getByRole('heading', { name: mcpServer, exact: true }) })
  const reconnect = row.getByRole('button', { name: /^(重新连接|Reconnect)$/u })
  const refresh = pane.getByRole('button', { name: /^(刷新清单|Refresh inventory)$/u })
  const inventory = response => response.url().endsWith('/api/gisContentCenter/listContent')
  const current = async () => {
    const [response] = await Promise.all([page.waitForResponse(inventory), refresh.click()])
    const { result } = await response.json()
    assert(result?.ok === true, 'CONNECTOR_INVENTORY')
    return result.value.connectors.find(item => item.id === 'mcp:' + mcpServer)
  }
  const before = await current()
  assert(before?.status === 'connected' && before.registeredToolCount > 0, 'CONNECTOR_INITIAL')
  const stop = join(barrier, 'call-release')
  const entered = join(barrier, 'entered-inspect')
  await rm(entered, { force: true })
  await writeFile(join(barrier, 'mode'), 'hold-call')
  const running = turn(connectorPrompt)
  // Cleanup releases the fixture even when an assertion fails.
  void running.catch(() => {})
  let drained, reconnecting
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)])
    while (!exists(entered)) await delay(40, undefined, { signal: deadline })
    reconnecting = page.waitForResponse(response => response.url().endsWith('/api/gisContentCenter/setConnectorState'))
    void reconnecting.catch(() => {})
    await reconnect.click()
    await section.getByRole('status').filter({ hasText: /^(正在更新连接器状态…|Updating connector state…)$/u }).waitFor()
    drained = await current()
    assert(drained?.status === 'draining' && drained.generation === before.generation && !exists(stop), 'CONNECTOR_DRAIN')
    await row.getByText(/^(正在等待请求完成|Finishing pending requests)$/u).waitFor()
    await snap('content-connector-draining')
  } finally { createPrivateFile(stop, '') }
  const [{ result }, observed] = await Promise.all([reconnecting.then(response => response.json()), running])
  const call = resultCall(observed, connectorTool)
  assert(observed.native.toolCalls.length === 1, 'CONNECTOR_REQUEST_RESULT')
  const after = result?.value
  assert(result?.ok === true && after?.status === 'connected' && after.generation === before.generation + 1, 'CONNECTOR_RECONNECT')
  await section.getByText(/^(连接器已重新连接|Connector reconnected\.)$/u).waitFor()
  return { reconnect: 'confirmed', drain: 'observed', before, drained, after, callId: call.toolCallId }
}

async function contentCenter(plan, steps, snapshot, barrier) {
  const { page, snap, signal } = steps
  const openCenter = () => page.getByRole('button', { name: /^(打开内容中心|Open content center)/u }).click()
  await openCenter()
  const pane = page.getByRole('region', { name: /^(内容中心|Content center)$/u })
  const domains = {}
  for (const domain of plan.domains) {
    signal.throwIfAborted()
    const name = domainButtons[domain]
    await pane.getByRole('button', { name }).click()
    const section = pane.getByRole('region', { name })
    await section.waitFor()
    const rows = section.getByRole('listitem')
    if (domain === 'packs') {
      for (const name of plan.mountedPacks) await section.getByRole('heading', { name, exact: true }).waitFor()
      domains.packs = { mountedPacks: plan.mountedPacks }
    }
    if (domain === 'assets') {
      domains.assets = await activateAsset(section, page)
      await snap('content-assets')
      await openCenter()
      continue
    }
    if (domain === 'skills') {
      await section.getByRole('button', { name: /^(重新扫描工作区技能|Rescan workspace skills)$/u }).click()
      await section.getByText(/^(工作区技能诊断已刷新|Workspace skill diagnostics refreshed\.)$/u).waitFor()
    }
    if (domain === 'extensions') await section.getByText(extensionId, { exact: true }).waitFor()
    if (domain === 'connectors') domains.connectors = await connectorDrain(pane, section, steps, barrier)
    if (domain === 'grants') assert(await rows.count() > 0 && await section.getByRole('button').count() === 0, 'CONTENT_GRANTS')
    domains[domain] = { ...domains[domain], rows: await rows.count() }
    await snap('content-' + domain)
  }
  await pane.getByRole('button', { name: domainButtons.extensions }).click()
  const row = pane.getByRole('listitem').filter({ has: page.getByText(extensionId, { exact: true }) })
  await row.getByRole('button', { name: /^(起草卸载请求|Draft uninstall)$/u }).click()
  const preview = row.getByRole('region', { name: /^(操作草稿预览|Action draft preview)$/u })
  await preview.getByText(snapshot, { exact: true }).waitFor()
  await snap('content-uninstall-draft')
  await preview.getByRole('button', { name: /^(取消预览|Cancel preview)$/u }).click()
  return domains
}

async function creationJourney(plan, steps, findings, barrier, expectedFeatures) {
  const { turn, newSession, snap, signal } = steps
  const allow = action => ({ action, extensionId, decision: 'allow' })
  const authored = await turn(plan.steps[0].prompt, { approval: allow('author') })
  const publication = resultCall(authored, 'gis_extension_author').result.receipt?.readback
  const snapshot = publication?.snapshot_id
  assert(publication?.extension_id === extensionId && publication.publication === 'published' &&
    publication.enabled === true && digest.test(snapshot ?? ''), 'CREATION_PUBLICATION')
  await snap('author')
  await newSession()
  const ran = await turn(plan.steps[1].prompt)
  for (const tool of plan.steps[1].tools) resultCall(ran, tool)
  const executed = resultCall(ran, 'gis_extension_run_operator')
  const retry = executed.arguments
  const file = 'runs/v17-screened/screened.geojson'
  const published = executed.result.receipt.files.find(item => item.path === file)
  const bytes = await readFile(join(plan.root, 'work', file), { signal })
  const output = await reopen(plan.root, file, signal)
  assert(sha(bytes) === published?.sha256 && bytes.length === published.size_bytes &&
    output.epsg === 4326 && output.features === expectedFeatures, 'CREATION_READBACK')
  const nextOutput = 'runs/v17-revoked-check'
  const target = { extension_id: extensionId, expectedSnapshotId: snapshot }
  const revoke = await turn(plan.steps[2].prompt + ' Exact target ' + JSON.stringify(target), { approval: allow('revoke') })
  const revoked = resultCall(revoke, 'gis_extension_manage', call => call.result?.isError === false &&
    call.arguments?.action === 'revoke' && call.arguments?.expectedSnapshotId === snapshot).result.receipt.readback
  assert(revoked.revoked === true && revoked.snapshot_id === snapshot, 'CREATION_REVOKE')
  const retryArgs = { ...retry, output_dir: nextOutput }
  const denied = await turn(plan.steps[3].prompt + ' Exact arguments ' + JSON.stringify(retryArgs))
  resultCall(denied, 'gis_extension_run_operator', call => call.result?.isError === true && call.result.code === 'EXTENSION_REVOKED' &&
    isDeepStrictEqual(call.arguments, retryArgs))
  assert(!exists(join(plan.root, 'work', nextOutput)), 'CREATION_REVOKED_WRITE')
  findings.domains = await contentCenter(plan, steps, snapshot, barrier)
  const uninstall = await turn(plan.steps[4].prompt + ' Exact target ' + JSON.stringify(target),
    { approval: { ...allow('uninstall'), expectedSnapshotId: snapshot, removesSelection: true } })
  const removed = resultCall(uninstall, 'gis_extension_manage', call => call.result?.isError === false &&
    call.arguments?.action === 'uninstall' && call.arguments?.expectedSnapshotId === snapshot).result.receipt.readback
  assert(removed.installed === false && removed.snapshot_id === snapshot, 'CREATION_UNINSTALL')
  signal.throwIfAborted()
  findings.lifecycle = { publication, operatorOutput: { ...published, epsg: output.epsg, features: output.features },
    revoked, refusal: 'EXTENSION_REVOKED', removed }
  findings.contentChecks = {
    connectorDrain: { status: 'PASS' },
    liveShareViewer: await viewerDenial(),
  }
  await snap('uninstalled')
}

async function openSurveyProject(page) {
  const column = page.locator('[data-rightbar-col]')
  const expand = page.locator('[data-sidebar-right-expand]:visible')
  if (await expand.isVisible()) await expand.click()
  const guide = column.locator('[data-sidebar-right-guide-entry="files"]:visible')
  if (await guide.isVisible()) await guide.click()
  for (const dir of ['assets', 'journey-b']) {
    await column.getByRole('button', { name: dir, exact: true }).click()
  }
  await column.getByRole('button', { name: 'survey.qgz', exact: true }).click()
  const preview = column.getByTestId('gis-preview')
  await preview.getByRole('button', { name: /^(打开此工程文件|Open this project file)$/u }).click()
  await preview.getByText('Mizunoki control and traverse survey', { exact: true }).waitFor()
}

async function runJourney(plan, env, archives, credential, batch, signal) {
  const { runWeb } = await import('./g8-web.mjs')
  const scratch = await mkdtemp(plan.id === 'journey-e' ? '/var/tmp/v17-e-live-' : join(batch, 'scratch-'))
  const previous = Object.fromEntries(['TMPDIR', 'GIS_SANDBOX_MODE', 'GIS_RESOURCE_BROKER_DB'].map(name => [name, process.env[name]]))
  const settings = { ...verified, ...env, TMPDIR: scratch, GIS_E2E_BUDGET_CAP: budgetCap }
  Object.assign(process.env, { TMPDIR: scratch, GIS_SANDBOX_MODE: sandbox, GIS_RESOURCE_BROKER_DB: env.GIS_RESOURCE_BROKER_DB })
  try {
    const source = join(scratch, 'fixtures')
    const manifest = await stageV17Fixtures(source, { journey: plan.id.at(-1) })
    const checked = await verifyV17Fixtures(source)
    assert.equal(checked.files, manifest.files.length, 'FIXTURE_VERIFICATION')
    signal.throwIfAborted()
    const flags = [...plan.flags, '--stage-data', source]
    let survey
    if (plan.id === 'journey-a') {
      const declarations = JSON.parse(await readFile(join(source, 'journey-a', 'spectral-requests.json'), 'utf8'))
      flags.push('--pack-config', JSON.stringify({ 'gis-rs-spectral': {
        workspaceRoot: join(plan.root, 'work'), memoryTierGiB: 1, assets: Object.values(declarations).map(row => row.asset),
      } }))
    }
    if (plan.id === 'journey-b') {
      survey = await surveyRequests(source)
      flags.push('--pack-config', JSON.stringify(await surveyConfig(join(plan.root, 'work'), manifest, survey)))
    }
    if (plan.id === 'journey-c') flags.push('--pack-config', JSON.stringify(cartographyConfig(plan.root)))
    if (plan.id === 'journey-d') {
      const importRoot = join(scratch, 'asset-import')
      mkdirSync(importRoot, { mode: 0o700 })
      flags.push('--pack-config', JSON.stringify({ 'gis-asset-registry': { root: join(plan.root, 'asset-registry'), importRoot } }))
    }
    if (plan.id === 'journey-e') {
      const importRoot = join(scratch, 'asset-import')
      const stagedPack = join(importRoot, assetPack)
      mkdirSync(stagedPack, { recursive: true, mode: 0o700 })
      createPrivateFile(join(stagedPack, 'operator-task.json'), await readFile(join(source, 'journey-e', 'operator-task.json')))
      flags.push('--pack-config', JSON.stringify({ 'gis-asset-registry': { root: join(scratch, 'asset-registry'), importRoot } }))
    }
    const hostEnv = { ...process.env, ...settings, GIS_LAUNCHER_ENV_FILE: credential }
    delete hostEnv.GIS_E2E_INPUT_RATE
    delete hostEnv.GIS_E2E_OUTPUT_RATE
    delete hostEnv.GIS_MAP_SEMANTIC_QA
    if (plan.GIS_MAP_SEMANTIC_QA) hostEnv.GIS_MAP_SEMANTIC_QA = plan.GIS_MAP_SEMANTIC_QA
    const open = isolateLiveHost(hostEnv)
    mkdirSync(plan.root, { mode: 0o700 })
    save(plan.root, 'fixture-verification.json', { manifest, checked })
    const host = await open(plan.root, archives, 'web', model, flags)
    const findings = {}
    let connector
    try {
      if (plan.id === 'journey-e') connector = connectorFixture(scratch, host.auth.runtime)
    } catch (error) {
      await host.close({ code: 0, signal: null, timedOut: false })
      throw error
    }
    await runWeb(plan.root, host, true, {
      sandboxMode: sandbox, signal, captureMapComparison: plan.id === 'journey-c',
      ...(plan.id === 'journey-c' && { turnTimeoutMs: 210000 }),
      ...(connector && { hostPatch: connector.hostPatch }),
      run: async steps => {
        observedLaunch(plan, host.auth.launch)
        mkdirSync(join(plan.root, 'work', 'runs'), { recursive: true, mode: 0o700 })
        switch (plan.id) {
          case 'journey-a': return vectorAndSurvey(plan, steps, findings)
          case 'journey-b':
            const staged = await verifyV17Fixtures(join(plan.root, 'work/assets'))
            await openSurveyProject(steps.page)
            return surveyJourney(plan, steps, findings, survey, staged.journeys.b)
          case 'journey-c': return cartographyJourney(plan, steps, findings, scratch)
          case 'journey-d': return workflowJourney(plan, steps, findings,
            json(join(plan.root, 'launcher-verification.json'), 'WORKFLOW_DEPLOYMENT').releaseDigest, checked.journeys.d.parcels)
          case 'journey-e': return creationJourney(plan, steps, findings, connector.barrier, checked.journeys.e.retainedFeatures)
          default: throw fail('MATRIX_JOURNEY')
        }
      },
    })
    // runWeb has awaited Chromium, the CLI Host and proxy settlement.
    const { usage, rows } = json(join(plan.root, 'ledger.json'), 'BUDGET')
    checkUsage(usage, host.auth.launch.budgetCap)
    assert(rows.length > 0, 'BUDGET')
    if (plan.id === 'journey-e') {
      const attempts = json(join(plan.root, 'attempts.json'), 'JOURNEY_E_HTTP')
      const successful = new Set(attempts.filter(attempt => attempt.status === 200).map(attempt => attempt.requestId))
      assert(attempts.length === rows.length && successful.size === rows.length &&
        rows.every(row => successful.has(row.requestId)), 'JOURNEY_E_HTTP')
      const isolatedProxyScan = json(join(plan.root, 'scan.json'), 'MATRIX_SCAN')
      assert(isolatedProxyScan.hits === 0, 'MATRIX_SCAN')
      findings.liveApi = { http200: successful.size, committed: usage.committed, isolatedProxyScan }
    }
    if (plan.id === 'journey-c') {
      const images = rows.filter(row => row.sessionId === findings.cartography.critique.session &&
        row.model === model && row.status === 'settled' && row.inlineImageCount > 0 && row.inlineImageBytes > 0)
      const replies = json(join(plan.root, 'image-replies.json'), 'CARTOGRAPHY_IMAGE_REPLY')
      assert.equal(replies.length, 1, 'CARTOGRAPHY_IMAGE_REPLY')
      const [reply] = replies
      assert(images.length === 1 && images[0].requestId === reply.requestId && images[0].inlineImageCount === 1 &&
        reply.mapPngSha256 === findings.cartography.critique.baselineSha256, 'CARTOGRAPHY_IMAGE_WAL')
      const review = JSON.parse(reply.text)
      assert(typeof review.critique === 'string' && review.critique.trim() &&
        sha(review.critique.trim()) === findings.cartography.critique.sha256, 'CARTOGRAPHY_IMAGE_CRITIQUE')
      assert.deepEqual(review.revision, json(join(plan.root, 'revision.json'), 'CARTOGRAPHY_REVISION').delta)
      findings.cartography.imageRequests = images.map(({ requestId, inlineImageCount, inlineImageBytes }) =>
        ({ requestId, inlineImageCount, inlineImageBytes }))
    }
    const status = 'PASS'
    save(plan.root, 'journey-result.json', { status, covers: plan.covers, ...findings })
    try {
      if (credential) await scanIsolated(plan.root, credential, model)
      else await scan(plan.root)
    } catch (error) {
      await rm(join(plan.root, 'journey-result.json'))
      throw error
    }
    return { id: plan.id, status, committed: usage.committed }
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    const registry = join(scratch, 'asset-registry')
    if (plan.id === 'journey-e' && exists(registry)) {
      for (const dir of readdirSync(registry, { recursive: true, withFileTypes: true })) {
        if (dir.isDirectory()) chmodSync(join(dir.parentPath, dir.name), 0o700)
      }
    }
    await rm(scratch, { recursive: true, force: true })
  }
}

function cli(args) {
  const { values } = parseArgs({ args, options: {
    'dry-run': { type: 'boolean' }, verify: { type: 'boolean' }, summarize: { type: 'boolean' },
    journey: { type: 'string' }, retry: { type: 'boolean' },
    out: { type: 'string' }, 'env-file': { type: 'string' }, 'release-install': { type: 'string' },
  } })
  const { journey, retry } = values
  const dryRun = values['dry-run'] === true
  const verify = values.verify === true
  const summarize = values.summarize === true
  if (!values.out?.trim() || [dryRun, verify, summarize, journey !== undefined].filter(Boolean).length !== 1 ||
      (journey !== undefined && journey !== 'all' && !Object.hasOwn(journeys, journey)) ||
      (retry && (!journey || journey === 'all')) ||
      ((journey !== undefined || values['env-file'] !== undefined) && !values['env-file']?.trim()) ||
      (journey === undefined && values['release-install'] !== undefined) ||
      (journey === undefined && !summarize && values['env-file'] !== undefined)) throw fail('MATRIX_USAGE')
  return { dryRun, verify, summarize, journey, retry, out: resolve(values.out),
    credential: values['env-file'] && resolve(values['env-file']), release: values['release-install'] ?? process.env.GIS_TEST_PACKS }
}

async function main(args) {
  const options = cli(args)
  const plans = planMatrix()
  const paths = matrixPaths(options.out, plans)
  const { batch, summary, roots, env } = paths
  const selected = roots.filter(plan => options.journey === 'all' || plan.id === 'journey-' + options.journey)
  const runnerInfo = options.dryRun || selected.some(plan => plan.id === 'journey-e') ? prebuiltRunner() : undefined
  if (options.credential && (within(options.out, options.credential) || (options.release &&
      (within(resolve(options.release), options.credential) || within(options.credential, resolve(options.release)))))) {
    throw fail('MATRIX_CREDENTIAL_LOCATION')
  }
  if (options.summarize || options.verify) {
    privatePrincipal(options.out, 'directory', 'MATRIX_DIRECTORY')
    privatePrincipal(batch, 'directory', 'MATRIX_DIRECTORY')
  } else {
    privateDirectory(options.out)
    privateDirectory(batch)
  }
  const scenarioRoots = [summary, ...roots.map(plan => plan.root)]
  guardMatrixDatabases(env, scenarioRoots)
  if (options.dryRun) {
    save(options.out, 'dry-run-plan.json', { status: 'DRY_RUN', model, ...verified, chromiumSandbox: true,
      budgetNanoUsd: MATRIX_BUDGET, physicalPacks, prebuiltRunner: runnerInfo, databases: env,
      modeA: hasXpra() ? { status: 'UNVERIFIED', reason: 'DRY_RUN' }
        : { status: 'LIMITED', reason: 'XPRA_NOT_ON_PATH' }, journeys: plans })
    console.log('DRY_RUN validated 12 physical packs across 5 journeys')
    return
  }

  const lock = join(batch, 'matrix.lock')
  // A killed process leaves the lock and the SQLite claim for operator reconciliation.
  createPrivateFile(lock, String(process.pid) + '\n')
  const interrupt = new AbortController()
  const stop = () => interrupt.abort(fail('MATRIX_INTERRUPTED'))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const history = join(batch, 'attempts')
    const attempts = priorAttempts(history, roots)
    scenarioRoots.push(...attempts.map(attempt => attempt.root))
    guardMatrixDatabases(env, scenarioRoots)
    if (options.verify) {
      const completed = roots.filter(plan => exists(plan.root))
      assert(completed.length > 0, 'MATRIX_JOURNEY_INCOMPLETE')
      const budget = settledBatch(env, completed, attempts)
      console.log(JSON.stringify({ ...budget, journeys: completed.map(plan => plan.id), archivedAttempts: attempts.length }))
      return
    }
    if (options.summarize) {
      settledBatch(env, roots, attempts)
      const statuses = roots.map(({ id, root }) => ({ id, status: json(join(root, 'journey-result.json'), 'MATRIX_JOURNEY_INCOMPLETE').status }))
      const coverage = Object.fromEntries(physicalPacks.map(name => {
        const pack = packId(name)
        const covered = roots.filter(plan => plan.covers.includes(pack) &&
          json(join(plan.root, 'launch.json'), 'MATRIX_LAUNCH_METADATA').mountedPacks.includes(pack)).map(plan => plan.id)
        assert(covered.length > 0, 'MATRIX_COVERAGE')
        return [pack, covered]
      }))
      privateDirectory(summary)
      save(summary, 'journey-status.json', statuses)
      const result = await saveMatrixSummary(summary, { env, coverage, scanRoot: options.out, credential: options.credential, model,
        journeys: [...roots, ...attempts.map(attempt => ({ id: attempt.attemptId, root: attempt.root }))] })
      console.log(JSON.stringify({ ...result, statuses }))
      return
    }
    const archives = releaseArchives(options.release, selected)
    pinnedNode(process.env)
    trustedPython()
    if ((!options.retry && selected.some(plan => exists(plan.root))) || exists(summary)) throw fail('MATRIX_OUTPUT_EXISTS')
    if (!exists(env.GIS_E2E_MATRIX_DB)) {
      if (options.retry || attempts.length || roots.some(plan => exists(plan.root)) || exists(env.GIS_RESOURCE_BROKER_DB) ||
          [env.GIS_E2E_MATRIX_DB, env.GIS_RESOURCE_BROKER_DB].some(path =>
            ['-wal', '-shm', '-journal'].some(suffix => exists(path + suffix)))) throw fail('BUDGET')
      initializeMatrixBudget(env.GIS_E2E_MATRIX_DB)
    }
    if (options.retry) {
      const [plan] = selected
      assert(exists(plan.root) && !exists(join(plan.root, 'journey-result.json')), 'MATRIX_ATTEMPT_COMPLETE')
      const attemptId = plan.id + '-' + randomUUID()
      const { remaining } = settledBatch(env, roots.filter(item => item !== plan), [...attempts, { ...plan, attemptId }])
      if (remaining < MATRIX_BUDGET.floor) throw fail('BUDGET')
      privateDirectory(history)
      const root = join(history, attemptId)
      renameSync(plan.root, root)
      attempts.push({ ...plan, attemptId, root })
      scenarioRoots.push(root)
    }
    for (const plan of selected) {
      guardMatrixDatabases(env, scenarioRoots)
      const { remaining } = settledBatch(env, roots, attempts)
      if (remaining < MATRIX_BUDGET.floor) throw fail('BUDGET')
      interrupt.signal.throwIfAborted()
      const result = await runJourney(plan, env, archives, options.credential, batch, interrupt.signal)
      settledBatch(env, roots, attempts)
      console.log(JSON.stringify(result))
    }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    unlinkSync(lock)
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    // Do not serialize arbitrary parser, filesystem, browser or provider errors.
    const label = /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message
      : /^[A-Z][A-Z0-9_]+$/u.test(error.code) ? error.code : 'MATRIX_FAILED'
    console.error('v17-live-matrix ' + label)
    if (label === 'MATRIX_USAGE') {
      console.error('Use --dry-run --out <dir>, --journey <a|b|c|d|e|all> --out <dir> --env-file <path> [--release-install <path>] [--retry], --verify --out <dir>, or --summarize --out <dir> [--env-file <path>].')
    }
    process.exitCode = 1
  }
}
