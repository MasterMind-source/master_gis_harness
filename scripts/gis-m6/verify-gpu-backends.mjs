/** Execute offline backend refusal and CPU fallback acceptance in native GIS plugins. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { asset, cloud, command, declaration, nativeHost, output, python, read, root, save, sha } from './evidence.mjs'

const telemetry = command('nvidia-smi', ['--query-gpu=name,uuid,driver_version,memory.total,memory.used,temperature.gpu', '--format=csv'])
const driver = command('/usr/bin/python3', ['-I', '-c', [
  'import ctypes, json',
  'cuda = ctypes.CDLL("libcuda.so.1")',
  'count = ctypes.c_int()',
  'init = cuda.cuInit(0)',
  'enumeration = cuda.cuDeviceGetCount(ctypes.byref(count)) if init == 0 else None',
  'print(json.dumps(dict(cuInit=init, cuDeviceGetCount=enumeration, devices=count.value)))',
].join('\n')])
const devices = ['/dev', '/dev/nvidia-caps'].flatMap(dir => existsSync(dir)
  ? readdirSync(dir).map(name => join(dir, name)).filter(path => path.startsWith('/dev/nvidia') && statSync(path).isCharacterDevice())
  : [])
const uvArchive = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'uv/archive-v0')
const cachedCudaTorch = existsSync(uvArchive) ? readdirSync(uvArchive)
  .map(item => join(uvArchive, item, 'torch/lib/libtorch_cuda.so')).filter(existsSync) : []
const probes = {
  cachedCudaTorch,
  artifactScope: 'Host PATH, system GIS Python, local OCI inventory, and UV CUDA Torch cache candidates. Cache candidates have no admitted GIS GPU adapter or runtime manifest.',
  cuda: driver, devices, nvidiaSmi: telemetry,
  executables: Object.fromEntries(['colmap','odm','rnx2rtkp','docker','podman'].map(name => [name, command('which', [name])])),
  python: command('/usr/bin/python3', ['-I', '-c', [
    'import importlib.util as u, json',
    'print(json.dumps({m: bool(u.find_spec(m)) for m in ["pycolmap", "torch", "onnxruntime", "numpy", "osgeo"]}))',
  ].join('\n')]),
  ociImages: Object.fromEntries(['docker','podman'].map(name => [name, command(name, ['images', '--format', '{{.Repository}}:{{.Tag}}'])])),
}
// These recipes use the CPU runtime. Keep CUDA hidden from the test host after probing.
process.env.CUDA_VISIBLE_DEVICES = ''
const lane = mkdtempSync(join(output, 'gpu-run-'))
process.env.TMPDIR = join(lane, 'tmp')
mkdirSync(process.env.TMPDIR)
const workspace = join(lane, 'workspace')
const runtimeRoot = join(lane, 'empty-backend')
mkdirSync(join(workspace, 'assets'), { recursive: true })
mkdirSync(join(workspace, 'runs'))
mkdirSync(runtimeRoot)
python('fixtures.py', [join(workspace, 'assets')])
const host = await nativeHost(lane, workspace)
const file = name => asset(workspace, 'assets/' + name)
const declare = (name, value) => declaration(workspace, 'assets/' + name + '.json', value)
const label = 'Step 13 analytical fixture'
const fake = path => ({ path, sha256: '1'.repeat(64) })
const images = [1,2,3].map(index => ({ ...fake(`assets/photo-${index}.jpg`), sha256: String(index).repeat(64) }))
const set = { id: 'control', images, source: label, license: 'MIT' }
const tests = {}
const pluginProfiles = Object.fromEntries(['ext-colmap','photo-reconstruction','photo-solver','ext-opendronemap',
  'rs-detection','rs-segmentation','rs-classification','rs-change','ext-rtklib'].map(id => {
  const path = join('packages/gis', id, 'src/backend-profile.json')
  const absolute = join(root, path)
  const profile = read(absolute)
  return [id, { path, sha256: sha(absolute), variant: profile.variant,
    pinnedWheels: profile.wheels?.map(wheel => ({ filename: wheel.filename, sha256: wheel.sha256 })),
    imageDigest: profile.image_digest }]
}))
const disk = () => ({
  temporary: readdirSync(tmpdir()).sort(),
  runs: readdirSync(join(workspace, 'runs')).sort(),
})
async function boundary(id, operation) {
  const before = disk()
  const count = host.childCount()
  let details = {}
  let error
  try { details = await operation() } catch (failure) { error = String(failure.stack ?? failure) }
  const after = disk()
  const exits = await host.exits(count)
  const leakedTempFiles = after.temporary.filter(name => !before.temporary.includes(name))
  const leakedRunEntries = after.runs.filter(name => !before.runs.includes(name))
  const leakedProcesses = exits.filter(child => !child.exited).length
  tests[id] = { status: error || leakedTempFiles.length || leakedRunEntries.length || leakedProcesses ? 'FAIL' : 'PASS',
    ...details, exits, leakedTempFiles, leakedRunEntries, leakedProcesses, error }
}
const missing = (id, config) => boundary(id, async () => {
  const tools = host.tools()
  await assert.rejects(host.apply(id, config), /BACKEND_UNAVAILABLE/)
  assert.deepEqual(host.tools(), tools)
  return { refusal: 'BACKEND_UNAVAILABLE', toolRegistered: false }
})

async function rasterCases(id, name, config, request, failRequest, code) {
  await host.apply(id, config)
  assert(host.tools().includes(name))
  await boundary(id, async () => {
    const invalid = await host.call(name, { ...request, device: 'cuda' })
    assert.equal(invalid.isError, true, JSON.stringify(invalid))
    assert.match(JSON.stringify(invalid.content), /INVALID_REQUEST|unrecognized|unexpected|device/i)
    assert.equal(invalid.value, undefined)
    const count = host.childCount()
    const failed = await host.call(name, failRequest)
    assert.equal(failed.isError, true, JSON.stringify(failed))
    assert.equal(failed.value, undefined)
    assert.match(JSON.stringify(failed.content), code)
    assert(host.childCount() > count, 'The negative fixture must reach the worker')
    return { refusal: invalid.content, workerFailure: failed.content }
  })
  const result = await host.call(name, request)
  const checks = {
    'rs-detection': value => value.detectionCount === 1,
    'rs-segmentation': value => value.objectCount === 2 && value.assignedPixels === 1024,
    'rs-classification': value => value.counts.mapped === 1024 && value.classCounts.every(entry => entry.pixels === 512),
    'rs-change': value => value.counts.positive === 1024 && Math.abs(value.minimum - 0.25) < 1e-6,
  }
  const passed = !result.isError && checks[id](result.value)
  tests[id].cpu = { status: passed ? 'PASS' : 'FAIL', result }
}

try {
  await missing('ext-colmap', { runtimeRoot, datasets: [{ ...set, camera: { width: 32, height: 32, fx: 20, fy: 20, cx: 16, cy: 16 } }] })
  await missing('photo-solver', { runtimeRoot, datasets: [{ ...set, images: images.slice(0,2) }] })
  await missing('photo-reconstruction', { runtimeRoot, datasets: [{ ...set, modelSource: label, model: {
    cameras: fake('assets/model/cameras.txt'), images: fake('assets/model/images.txt'), points3D: fake('assets/model/points3D.txt'),
  } }] })
  await missing('ext-opendronemap', { runtimeRoot, datasets: [set], timeoutMs: 15000 })
  await missing('ext-rtklib', { backendPath: join(runtimeRoot, 'rnx2rtkp'), datasets: [{
    id: 'control', station: 'control', observation: fake('assets/control.21o'), navigation: fake('assets/control.21n'),
    source: label, sourceVersion: '1', terms: 'MIT',
  }] })

  const scenes = ['template.tif','bad-template.tif'].map((templateName, index) => {
    const scene = file('scene.tif')
    const template = file(templateName)
    const declaration = declare('detection-' + index, {
      schema_id: 'gis-harness/landsat-template-input@1.0', product_family: 'LANDSAT_C2_L2_SR', band: 'SR_B4', unit: 'DN',
      acquired: '2024-01-01T00:00:00Z', sensor: 'LANDSAT_8_OLI', product: label, source: label, license: 'MIT',
      template_origin: label, radiometry: 'UNSCALED_SR_DN', quality_encoding: '255_INCLUDE_0_EXCLUDE_OR_UNKNOWN',
      quality_source: label, target_label: 'control', scene, template,
    })
    return { scene, template, declaration }
  })
  const detect = input => ({ input, maxMeanDifferenceDn: 0, overlapPercent: 50, output: 'runs/detection' })
  await rasterCases('rs-detection', 'raster.detect_template', { inputs: scenes },
    detect(scenes[0].declaration.path), detect(scenes[1].declaration.path), /TEMPLATE_INVALID/)

  const encoding = '1_INCLUDE_0_EXCLUDE_255_UNKNOWN'
  const ndvi = file('before.tif')
  const physical = { quantity: 'NDVI', unit: '1', encoding: 'PHYSICAL_VALUES', sensor: label, product: label,
    ndvi_method: label, alignmentStatus: 'UNVERIFIED' }
  const masks = ['qa.tif','bad-qa.tif'].map(file)
  const segments = masks.map((quality, index) => ({ ndvi, quality,
    declaration: declare('segment-' + index, { ...physical, schema_id: 'gis-harness/ndvi-region-input@1.0',
      source: label, license: 'MIT', acquired: '2024-01-01T00:00:00Z', ndvi,
      quality: { raster: quality, source: label, encoding },
    }),
  }))
  const segment = input => ({ input, levels: 4, output: 'runs/segmentation' })
  await rasterCases('rs-segmentation', 'raster.segment_regions', { inputs: segments },
    segment(segments[0].declaration.path), segment(segments[1].declaration.path), /MASK_VALUE_INVALID/)

  const classes = ['class.tif','bad-class.tif'].map((name, index) => {
    const raster = file(name)
    return { ...raster, declaration: declare('class-' + index, {
      schema_id: 'gis-harness/reference-label-input@1.0', raster_ref: raster.path, raster_sha256: raster.sha256,
      source: label, sourceTime: '2024-01-01', sourceVersion: '1', license: 'MIT', attribution: label,
      classSchema: { id: 'control', version: '1.0.0' }, sourceNoData: null,
      classes: [{ code: 1, label: 'ground' }, { code: 2, label: 'object' }],
      classMap: [{ sourceValue: 1, classCode: 1 }, { sourceValue: 2, classCode: 2 }], unknownValues: [],
    }) }
  })
  const classify = inputRaster => ({ inputRaster, outputDir: 'runs/classification', sourceType: 'DECLARED_GEOTIFF_REFERENCE' })
  await rasterCases('rs-classification', 'raster.reference_mask.prepare', { assets: classes },
    classify(classes[0].path), classify(classes[1].path), /CLASS_VALUE_UNDECLARED/)

  const epoch = (raster, acquired) => ({ raster_ref: raster.path, raster_sha256: raster.sha256, acquired, source: label, license: 'MIT' })
  const after = file('after.tif')
  const pairs = masks.map((mask, index) => ({ before: ndvi, after, mask,
    declaration: declare('change-' + index, { ...physical, schema_id: 'gis-harness/two-date-ndvi-input@1.0',
      before: epoch(ndvi, '2024-01-01'), after: epoch(after, '2024-02-01'),
      mask: { raster_ref: mask.path, raster_sha256: mask.sha256, source: label, license: 'MIT', encoding },
    }),
  }))
  const change = mask => ({ before: ndvi.path, after: after.path, mask, negative_threshold: -0.1,
    positive_threshold: 0.1, output: 'runs/change' })
  await rasterCases('rs-change', 'raster.change_detect', { pairs },
    change(masks[0].path), change(masks[1].path), /MASK_VALUE_INVALID/)
} finally {
  await host.close()
  const release = 'BLOCKED_BACKEND_ARTIFACT_ABSENT'
  const families = Object.fromEntries(Object.entries({
    COLMAP: ['ext-colmap','photo-reconstruction','photo-solver'],
    ODM: ['ext-opendronemap'],
    remoteSensingGeoAI: ['rs-detection','rs-segmentation','rs-classification','rs-change'],
  }).map(([family, plugins]) => [family, {
    plugins, cudaVisibility: 'HOST_PROBE_ONLY',
    artifacts: family === 'COLMAP' ? ['CUDA COLMAP executable or admitted CUDA pycolmap wheelhouse']
      : family === 'ODM' ? ['admitted ODM CUDA OCI image/rootfs']
      : ['admitted CUDA Torch/ONNX Runtime and GIS inference worker'],
    backendStatus: 'BACKEND_ARTIFACT_ABSENT', numericalComparison: 'BACKEND_ARTIFACT_ABSENT',
    guardrail: { maxDeviceMiB: 8192, workingBudgetMiB: 7680, workersPerDevice: 1,
      precision: 'FP16 only for compatible inference; keep geometry and accumulators at reference precision.',
      tiling: 'Bound tiles and halos before allocation; reject jobs beyond measured budget.',
      oom: 'Terminate and reap the worker, remove staging, and refuse publication. Release test pending.' },
  }]))
  save(join(output, 'gpu-verification.json'), {
    generatedAt: new Date().toISOString(), lane, probes, pluginProfiles, families, tests, cloud,
    runtimeAdmission: { status: 'BACKEND_ARTIFACT_ABSENT', cudaWorkersLaunched: 0,
      detail: 'No admitted GPU runtime for these plugins. Host CUDA device enumeration does not dispatch work.' },
    releaseGates: { 'gis-runtime-3d-gpu': release, 'E4 GPU photogrammetry': release },
  })
}
if (Object.values(tests).some(test => test.status !== 'PASS' || test.cpu?.status === 'FAIL')) process.exitCode = 1
