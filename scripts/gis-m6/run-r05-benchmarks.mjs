/** Run the fixed offline R05 scientific controls and report technology coverage separately. */
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { asset, command, declaration, experiments, nativeHost, output, python, read, save, sha } from './evidence.mjs'

const lane = mkdtempSync(join(output, 'r05-run-'))
process.env.TMPDIR = join(lane, 'tmp')
mkdirSync(process.env.TMPDIR)
const workspace = join(lane, 'workspace')
mkdirSync(join(workspace, 'assets'), { recursive: true })
mkdirSync(join(workspace, 'runs'))
const sentinelRoot = join(experiments, 'e3-sentinel2-ndvi')
const admission = read(join(sentinelRoot, 'admission-probe.json'))
const sceneId = 't1_20240219_leafoff'
const scene = admission.scenes[sceneId]
const sentinel = join(sentinelRoot, sceneId)
const dem = join(experiments, 'e2-raleigh-3dep/usgs-3dep-e2-raleigh-224x224.tif')
const gnssRuntime = join(experiments, 'm5/option-a-georinex')
const observation = join(experiments, 'm5/final-candidate-checks/native/d01-pQVSb0/assets/ab020270.21o')
const rerun = 'node scripts/gis-m6/verify-gpu-backends.mjs && node scripts/gis-m6/run-r05-benchmarks.mjs'
const domains = {}
const thresholds = {
  registration: { rmsePx: 0.25, rmseM: 2.5 },
  radiometry: { mae: 0.000002, rmse: 0.000002, absoluteBias: 0.000002 },
  hydrology: { terminalMassErrorCells: 0, accumulationRmseCells: 0, outletSnapErrorM: 1e-8, basinErrorCells: 0 },
  gnss: { coordinateErrorM: 0.0001, lengthErrorM: 0.0001, epochRmseSeconds: 0.000001,
    nativeEpochCountError: 0, nativeIntervalErrorSeconds: 0, nativeDurationErrorSeconds: 0 },
  pointcloud: { typeI: 0.05, typeII: 0.1, totalError: 0.05, minKappa: 0.85, groundElevationRmseM: 0.15 },
}
const datasetSources = {
  sentinel: { item: scene.item_id, stac: scene.stac_url, source: admission.scenes[sceneId].assets,
    admissionSha256: sha(join(sentinelRoot, 'admission-probe.json')) },
  raleigh: { source: 'USGS 3DEP Raleigh admitted E2 snapshot', path: dem, sha256: sha(dem) },
  gnss: { standard: 'IGS RINEX 3.04', station: 'NOAA NGS/UNAVCO AB02', doi: '10.7283/T5X63JX4',
    observation, sha256: sha(observation), runtimeManifestSha256: sha(join(gnssRuntime, 'runtime-manifest.json')) },
}
for (const band of ['B04','B08']) assert.equal(sha(join(sentinelRoot, scene.assets[band].file)), scene.assets[band].sha256)
const run = (action, ...args) => JSON.parse(python('r05.py', [action, ...args]))
run('prepare', workspace, sentinel, dem)
const host = await nativeHost(lane, workspace)
const file = name => asset(workspace, 'assets/' + name)
const declare = (name, value) => declaration(workspace, 'assets/' + name + '.json', value)
const label = 'Sentinel-2 L2A ' + scene.item_id
const license = 'Copernicus Sentinel data terms'
const calls = {}
async function call(name, args, refusal) {
  const result = await host.call(name, args)
  calls[name + '/' + Object.keys(calls).length] = { args, result }
  if (refusal) {
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.content), refusal)
    return result.content
  }
  assert.equal(result.isError, false, JSON.stringify(result))
  return result.value
}

async function domain(id, source, scope, execute) {
  const record = { source, scope, rerun, thresholds: thresholds[id] }
  domains[id] = record
  try { Object.assign(record, await execute(), { engineering: 'PASS' }) }
  catch (error) { Object.assign(record, { engineering: 'FAIL', scientificVerdict: 'NOT_EVALUATED', error: String(error.stack ?? error) }) }
}

function limits(metrics, bounds) {
  return Object.entries(bounds).every(([metric, boundary]) => Number.isFinite(metrics[metric]) && metrics[metric] <= boundary)
}

try {
  await domain('registration', datasetSources.sentinel, 'Same-grid translation diagnostic with nearest-neighbor GDAL warp; one UTM scene, five windows, 10 m resolution.', async () => {
    const assets = ['reference.tif','target.tif'].map(name => ({ ...file(name),
      band: 1, source: label, license, quantity: 'red reflectance DN', unit: 'DN',
    }))
    await host.apply('rs-geometric', { assets })
    const result = await call('raster.registration.evaluate', { reference: assets[0].path, target: assets[1].path,
      referenceBand: 1, targetBand: 1, output: 'runs/registration' })
    const detail = read(join(workspace, result.diagnostic_ref))
    const truth = [3, -2]
    const windows = detail.windows.filter(window => window.state === 'ACCEPTED')
    assert(windows.length >= 3)
    const squared = windows.map(window => window.candidate_offset_px.reduce((sum, value, axis) =>
      sum + (value - truth[axis]) ** 2, 0))
    const rmsePx = Math.sqrt(squared.reduce((sum, value) => sum + value, 0) / squared.length)
    const metrics = { rmsePx, rmseM: 10 * rmsePx, windows: windows.length, truth, candidate: detail.candidate_offset_px }
    return { metrics, scientificVerdict: limits(metrics, thresholds.registration) ? 'PASS' : 'FAIL' }
  })

  await domain('radiometry', datasetSources.sentinel, 'Sentinel-2 L2A decoding at scale 0.0001 and offset −0.1, then rs-spectral NDVI for absolute reflectance sums ≥ 0.02. Includes a native rs-radiometry Landsat control. Atmospheric retrieval is outside this benchmark.', async () => {
    const raster = file('reflectance.tif')
    const declaration = declare('reflectance', { schema_id: 'gis-harness/surface-reflectance-input@1.0',
      raster_ref: raster.path, raster_sha256: raster.sha256, quantity: 'SURFACE_REFLECTANCE',
      unit: '1', encoding: 'PHYSICAL_VALUES', pixel_qa: 'UNVERIFIED', source: label, license, sensor: 'Sentinel-2 MSI',
      roles: { red: { band: 1, wavelengths_nm: [650, 680] }, nir: { band: 2, wavelengths_nm: [800, 900] } },
    })
    await host.apply('rs-spectral', { assets: [{ ...raster, declaration }] })
    const result = await call('raster.spectral_index', { input: raster.path, index: 'ndvi', bandMap: { red: 1, nir: 2 }, output: 'runs/ndvi' })
    const metrics = run('spectral', workspace, sentinel, result.indexRaster)
    copyFileSync(join(sentinel, 'B04.tif'), join(workspace, 'assets/SENTINEL_B04.TIF'))
    const metadata = declare('sentinel-metadata', scene)
    const product = 'LC08_L2SP_016035_20240101_20240109_02_T1'
    const landsatFile = product + '_SR_B4.TIF'
    const corners = Object.fromEntries([
      ['UL', 712015, 3982545], ['UR', 712945, 3982545], ['LL', 712015, 3981615], ['LR', 712945, 3981615],
    ].flatMap(([corner, x, y]) => [[`CORNER_${corner}_PROJECTION_X_PRODUCT`, x],
      [`CORNER_${corner}_PROJECTION_Y_PRODUCT`, y], [`CORNER_${corner}_LAT_PRODUCT`, 36]]))
    const mtl = declare('landsat-analytical', { LANDSAT_METADATA_FILE: {
      PRODUCT_CONTENTS: { LANDSAT_PRODUCT_ID: product, PROCESSING_LEVEL: 'L2SP', COLLECTION_CATEGORY: 'T1',
        COLLECTION_NUMBER: '02', OUTPUT_FORMAT: 'GEOTIFF', FILE_NAME_BAND_4: landsatFile, DATA_TYPE_BAND_4: 'UINT16' },
      IMAGE_ATTRIBUTES: { SPACECRAFT_ID: 'LANDSAT_8', SENSOR_ID: 'OLI_TIRS', DATE_ACQUIRED: '2024-01-01', SCENE_CENTER_TIME: '12:00:00Z' },
      LEVEL2_PROCESSING_RECORD: { LANDSAT_PRODUCT_ID: product, PROCESSING_LEVEL: 'L2SP' },
      LEVEL2_SURFACE_REFLECTANCE_PARAMETERS: { REFLECTANCE_MULT_BAND_4: 0.0000275, REFLECTANCE_ADD_BAND_4: -0.2,
        QUANTIZE_CAL_MIN_BAND_4: 1, QUANTIZE_CAL_MAX_BAND_4: 65535 },
      PROJECTION_ATTRIBUTES: { ...corners, MAP_PROJECTION: 'UTM', DATUM: 'WGS84', ELLIPSOID: 'WGS84',
        UTM_ZONE: 17, ORIENTATION: 'NORTH_UP', GRID_CELL_SIZE_REFLECTIVE: 30, REFLECTIVE_SAMPLES: 32, REFLECTIVE_LINES: 32 },
    } })
    await host.apply('rs-radiometry', { datasets: [
      { id: 'sentinel', band: 4, source: label, license, raster: file('SENTINEL_B04.TIF'), metadata,
        window: { column: 0, row: 0, width: 256, height: 256 } },
      { id: 'landsat', band: 4, source: 'Analytical Landsat DN ramp', license: 'MIT', raster: file(landsatFile), metadata: mtl,
        window: { column: 0, row: 0, width: 32, height: 32 } },
    ] })
    const nativeSentinelRefusal = await call('raster.radiometry.decode_surface_reflectance',
      { dataset_ref: 'sentinel', output_name: 'sentinel' }, /INVALID_METADATA|UNSUPPORTED_PRODUCT/)
    const landsat = await call('raster.radiometry.decode_surface_reflectance', { dataset_ref: 'landsat', output_name: 'landsat' })
    metrics.nativeLandsatRed = run('landsat', workspace, landsat.reflectance_ref)
    const graded = [metrics.red, metrics.nir, metrics.ndvi, metrics.nativeLandsatRed]
    const passes = graded.every(metric => limits({ ...metric, absoluteBias: Math.abs(metric.bias) }, thresholds.radiometry))
    return { metrics, nativeSentinelRefusal, minimumAbsoluteNdviDenominator: 0.02,
      scientificVerdict: passes ? 'PASS_L2A_DECODING_AND_NDVI_ONLY' : 'FAIL' }
  })

  await domain('hydrology', { ...datasetSources.raleigh, plane: '24 × 32 eastward slope z = 200 − column; unit cell weights' },
    'D8 routing and accumulation conservation. Raleigh uses a fixed NW 48 × 48 crop if the full DEM has unresolved interior flow. Public terrain consistency is conditional on computed directions.', async () => {
    const runtime = { python: process.env.GIS_FLOW_PYTHON ?? join(experiments, 'm3/flow-venv/bin/python'),
      trustedRoots: [workspace], gdalVersion: '3.11.5', pyshedsVersion: '0.5', flatEpsilonMetres: 1e-5,
      maxFileBytes: 16777216, maxCells: 60000, maxOutputBytes: 8388608, memoryBytes: 2147483648, timeoutMs: 60000,
    }
    copyFileSync(dem, join(workspace, 'raleigh.tif'))
    await host.apply('hydro-terrainflow', runtime)
    await host.apply('hydro-watershed', runtime)
    const metrics = {}
    const fullInput = { dem: 'raleigh.tif', vertical_unit_to_metre: 1, output_dir: 'flow-raleigh-full' }
    const full = await host.call('hydro.terrainflow', fullInput)
    calls['raleigh-full'] = { args: fullInput, result: full }
    if (full.isError) assert.match(JSON.stringify(full.content), /UNRESOLVED_FLOW/)
    for (const [name, demName] of [['raleigh', 'raleigh-nw.tif'], ['plane', 'plane.tif']]) {
      const flow = name === 'raleigh' && !full.isError ? fullInput.output_dir : 'flow-' + name
      if (flow !== fullInput.output_dir) await call('hydro.terrainflow', { dem: demName, vertical_unit_to_metre: 1, output_dir: flow })
      const truth = run('hydro', workspace, flow, name)
      const outlet = { ...truth.center, x: truth.center.x - 1 }
      const watershed = await call('hydro.watershed', { flow_bundle: flow + '/manifest.json', outlet,
        snap_max_distance_m: 2, output_dir: 'watershed-' + name })
      const snap = watershed.snappedOutlet
      metrics[name] = { ...truth, flow, outletSnapDistanceM: snap.distanceM,
        outletSnapErrorM: Math.hypot(snap.snappedX - truth.center.x, snap.snappedY - truth.center.y),
        basinErrorCells: Math.abs(watershed.area.basinCells - truth.expectedBasinCells) }
    }
    return { metrics, runtime, publicFullExtent: full.isError ? 'UNRESOLVED_FLOW' : 'PASS',
      scientificVerdict: Object.values(metrics).every(value => limits(value, thresholds.hydrology)) ? 'PASS' : 'FAIL' }
  })

  await domain('gnss', { ...datasetSources.gnss, truth: 'ECEF header delta (3, 4, 12) m, 13 m length, 30 s epochs' },
    'RINEX 3.04 header coordinates and GPS epoch framing via GeoRinex. Native plugin inspects public RINEX 2.11. Carrier-phase position accuracy requires a different solver.', async () => {
    const metrics = run('rinex3', workspace, gnssRuntime)
    copyFileSync(observation, join(workspace, 'assets/ab020270.21o'))
    const inputs = ['ab020270.21o','rover.obs'].map(name => ({ ...file(name), source: name.endsWith('.obs')
      ? 'Step 13 analytical RINEX 3.04' : 'NOAA NGS/UNAVCO AB02', sourceVersion: '1', terms: 'Public source or analytical fixture' }))
    await host.apply('gnss-processing', { runtimeRoot: gnssRuntime, inputs })
    const nativeRinex3Refusal = await call('gnss.inspect_observation', { input_path: inputs[1].path }, /UNSUPPORTED_RINEX/)
    const result = await call('gnss.inspect_observation', { input_path: inputs[0].path })
    const { statistics } = result
    metrics.nativeEpochCountError = Math.abs(statistics.totalEpochs - 2880)
    metrics.nativeIntervalErrorSeconds = Math.abs(statistics.declaredIntervalSeconds - 30)
    metrics.nativeDurationErrorSeconds = Math.abs((Date.parse(statistics.lastEpochGps + 'Z') - Date.parse(statistics.firstEpochGps + 'Z')) / 1000 - 86370)
    const rtklib = read(join(output, 'gpu-verification.json')).tests['ext-rtklib']
    assert.equal(rtklib.status, 'PASS')
    return { metrics, nativeRinex3Refusal, rtklib: { status: 'BACKEND_ARTIFACT_ABSENT', refusal: rtklib,
      scope: 'Full carrier-phase solution unavailable. Existing ext-rtklib adapter exposes GPS single point.' },
    scientificVerdict: limits(metrics, thresholds.gnss) ? 'PASS_HEADER_AND_TIMING_ONLY' : 'FAIL' }
  })

  await domain('pointcloud', 'Analytical 64 × 64 sloping terrain and an 18 × 18 object elevated by 5 m.',
    'PDAL 2.9.3 SMRF, regularly sampled single-return synthetic LAS; no field generalization.', async () => {
    const version = command('pdal', ['--version'])
    assert.equal(version.exitCode, 0, JSON.stringify(version))
    assert.match(version.stdout, /pdal 2\.9\.3\b/)
    const las = join(workspace, 'labeled.las')
    const classified = join(workspace, 'classified.csv')
    const pipeline = join(workspace, 'smrf.json')
    const logs = []
    const stages = [
      [{ type: 'readers.text', filename: join(workspace, 'points.csv') },
        { type: 'writers.las', filename: las, minor_version: 2, dataformat_id: 0, scale_x: 0.001, scale_y: 0.001, scale_z: 0.001 }],
      [{ type: 'readers.las', filename: las }, { type: 'filters.assign', value: 'Classification = 0' }, { type: 'filters.smrf', cell: 1, slope: 0.15, window: 24, threshold: 0.5, scalar: 1.25 },
        { type: 'writers.text', filename: classified, order: 'X,Y,Z,Intensity,Classification', keep_unspecified: false, precision: 6 }],
    ]
    for (const [index, stage] of stages.entries()) {
      const file = pipeline.replace('.json', '-' + index + '.json')
      save(file, { pipeline: stage })
      const execution = command('pdal', ['pipeline', file])
      logs.push(execution)
      save(join(lane, 'pdal-executions.json'), logs)
      assert.equal(execution.exitCode, 0, JSON.stringify(execution))
    }
    const metrics = run('pointcloud', classified)
    const { minKappa, ...bounds } = thresholds.pointcloud
    return { metrics, version: version.stdout.trim(), scientificVerdict: limits(metrics, bounds) && metrics.kappa >= minKappa ? 'PASS' : 'FAIL' }
  })
} finally {
  try { await host.close() } finally {
    const engineering = Object.keys(domains).length === 5 && Object.values(domains).every(domain => domain.engineering === 'PASS') ? 'PASS' : 'FAIL'
    const scientificBenchmarkVerdict = Object.values(domains).some(domain => domain.scientificVerdict === 'FAIL') ? 'FAIL'
      : engineering !== 'PASS' ? 'INCOMPLETE' : 'PARTIAL_SCOPE_PASS'
    save(join(lane, 'native-calls.json'), calls)
    save(join(output, 'r05-benchmarks.json'), { lane, rerun, engineering, scientificBenchmarkVerdict, domains })
  }
}
if (Object.values(domains).some(domain => domain.engineering !== 'PASS' || domain.scientificVerdict === 'FAIL')) process.exitCode = 1
