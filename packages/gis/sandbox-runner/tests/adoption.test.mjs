/** Real adapter coverage for private job files, staged resources and directory commit. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import './isolated-broker.mjs'
import { AlgebraRunner } from '../../raster-algebra/src/runner.ts'
import { StatisticsRunner } from '../../raster-statistics/src/runner.ts'
import { previewRunner } from '../../data-preview/src/runner.ts'
import { selectProfile } from '../../rs-app-flood/src/profiles.ts'
import { publishArtifacts, runStaged, withSandbox, withWorkspace } from '../src/index.ts'

const gis = resolve(import.meta.dirname, '../..')
const root = await mkdtemp(join(tmpdir(), 'gis-adoption-'))
const signal = AbortSignal.timeout(60000)
const python = '/usr/bin/python3'
const identity = { sessionId: 'test', callId: 'adoption' }
const bounds = { python, trustedRoots: [root], maxFileBytes: 16777216, maxCells: 262144, memoryBytes: 1073741824, timeoutMs: 30000 }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
after(async () => {
  try { assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.gis-task-')), []) }
  finally { await rm(root, { recursive: true, force: true }) }
})

test('raster-runtime loads a sibling expression module and commits a verified group', async () => {
  await copyFile(join(gis, 'raster-algebra/tests/data/public/byte.tif'), join(root, 'byte.tif'))
  const runner = new AlgebraRunner({}, { ...bounds, maxTempBytes: 268435456 },
    join(gis, 'raster-algebra/src/backend.py'), join(gis, 'raster-runtime/runtime.py'))
  const request = { tool: 'raster.algebra', inputs: [{ id: 'a', path: 'byte.tif', band: 1 }], expression: 'a + 1',
    output: 'algebra', outputType: 'UInt16', outputNoData: { value: 65535 }, maskMode: 'all_inputs_valid', explicitMask: null, blockSize: 128 }
  const receipt = await runner.execute(request, root, signal, identity)
  assert.equal(receipt.qc.valid, 400)
  assert.deepEqual((await readdir(join(root, 'algebra'))).sort(), ['image.tif', 'manifest.json'])
  await assert.rejects(runner.execute(request, root, signal, identity), { code: 'OUTPUT_EXISTS' })
  await runner.dispose()
})

test('raster statistics verifies the single JSON artifact before exclusive commit', async () => {
  execFileSync(python, ['-I', '-B', join(gis, 'raster-statistics/tests/fixture.py'), root])
  const config = { ...bounds, maxZones: 256, maxComparisons: 1000000, maxOutputBytes: 1048576 }
  const worker = join(gis, 'raster-statistics/src/backend.py')
  const runner = new StatisticsRunner({}, config, worker)
  const request = { tool: 'raster.band_statistics', args: { input: 'input.tif', output: 'stats.json', bands: [1] } }
  const receipt = await runner.execute(request, root, signal, identity)
  assert.equal(receipt.output.sha256, hash(await readFile(join(root, 'stats.json'))))
  await assert.rejects(runner.execute(request, root, signal, identity), { code: 'OUTPUT_EXISTS' })
  await runner.dispose()
})

test('independent readback vetoes invalid receipts and late cancellation', async () => {
  const worker = join(root, 'fake.py')
  await writeFile(worker, "from pathlib import Path\nPath('/output/.workspace/a.json').write_text('{}')\nprint('{}')\n")
  const spec = { worker, fields: ['input'], target: 'output', stdoutBytes: 4096 }
  const job = { root, args: { input: 'fake.py', output: 'a.json' } }
  await assert.rejects(withWorkspace(spec, job, signal, async () => ({ path: 'a.json', sha256: 'wrong' })), { code: 'OUTPUT_QC_FAILED' })
  await assert.rejects(withWorkspace(spec, job, signal, async () => ({})), { code: 'OUTPUT_QC_FAILED' })
  const controller = new AbortController()
  await assert.rejects(publishArtifacts(root, 'a.json', Buffer.from('{}'), controller.signal, () => controller.abort()))
  assert.ok(!(await readdir(root)).includes('a.json'))
})

test('staged CPU probes consume verified package profiles', async () => {
  for (const pkg of ['3d-conversion', '3d-modeling', 'rs-change', 'map-statistics']) {
    const text = await runStaged({ root, worker: join(gis, pkg, 'src/backend.py'), stdoutBytes: 65536, probe: true }, signal)
    assert.equal(JSON.parse(text).status, 'ready', pkg + ' ' + text)
  }
})

test('flood probe requires a matching staged snapshot and profile ticket', async () => {
  const input = await mkdtemp(join(root, 'flood-'))
  const selection = await selectProfile({}, undefined, signal)
  await selection.stage(input, signal)
  const probe = async request => JSON.parse(await runStaged({
    root: input, worker: join(gis, 'rs-app-flood/src/backend.py'), args: ['--probe'], request, stdoutBytes: 65536,
  }, signal))
  const reply = await probe(selection.ticket)
  assert.equal(reply.status, 'ready', JSON.stringify(reply))
  assert.deepEqual(await probe({ ...selection.ticket, assetSnapshotDigest: '0'.repeat(64) }),
    { status: 'error', code: 'ASSET_SNAPSHOT_DRIFT' })
})

test('preview accepts only the packaged renderers', async () => {
  await assert.rejects(previewRunner().run(['-I', '-c', 'print(42)'], { signal, timeoutMs: 2000 }))
})

test('photo-camera runs ExifTool in the worker namespace on a sealed JPEG', async () => {
  const executable = '/usr/bin/exiftool'
  const executableSha256 = hash(await readFile(executable))
  const version = execFileSync(executable, ['-config', '', '-ver'], { encoding: 'utf8' }).trim()
  execFileSync(python, ['-I', '-B', '-c', 'from PIL import Image; Image.new("RGB",(7,9)).save("test.jpg")'], { cwd: root })
  const args = { images: [{ path: 'test.jpg', imageId: 'A' }], limits: { maxBytes: 1048576 },
    cameraModelRef: null, controlDatasetRef: null, detail: 'intake' }
  const result = await withWorkspace({ worker: join(gis, 'photo-camera/src/backend.py'), fields: ['images'],
    positional: true, target: '', stdoutBytes: 65536 }, { root, args, executable, executableSha256, version, ...identity },
  signal, async text => JSON.parse(text))
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result))
  assert.equal(result.images[0].width_px, 7)
  assert.equal(result.images[0].source.sha256, hash(await readFile(join(root, 'test.jpg'))))
})

test('the shared raster library serves inspection and grid preparation', async () => {
  const { GridRunner } = await import('../../raster-grid/src/runner.ts')
  const { Inspector } = await import('../../raster-io/src/runner.ts')
  const runtime = join(gis, 'raster-runtime/runtime.py')
  await copyFile(join(gis, 'raster-algebra/tests/data/public/byte.tif'), join(root, 'grid.tif'))
  const inspector = new Inspector({}, bounds, join(gis, 'raster-io/src/backend.py'), runtime)
  const metadata = await inspector.inspect('grid.tif', root, signal)
  assert.equal(metadata.width, 20)
  await inspector.dispose()
  const runner = new GridRunner({}, { ...bounds, maxBands: 8, maxTempBytes: 268435456, warpMemoryBytes: 16777216,
    gridTolerancePixels: 1e-9 }, join(gis, 'raster-grid/src/backend.py'), runtime)
  const result = await runner.execute({ tool: 'raster.prepare_pair', target: 'grid.tif', reference: 'grid.tif',
    output: 'checked', mode: 'align', resampling: 'nearest', dataKind: 'continuous' }, root, signal, identity)
  assert.equal(result.imageCreated, false)
  assert.deepEqual((await readdir(join(root, 'checked'))).sort(), ['manifest.json', 'qc.json'])
  await runner.dispose()
})

test('terrain slope is published from a verified worker file', async () => {
  const { TerrainRunner } = await import('../../terrain-derivatives/src/runner.ts')
  await copyFile(join(gis, 'raster-algebra/tests/data/public/byte.tif'), join(root, 'dem.tif'))
  const runner = new TerrainRunner({}, { ...bounds, maxOutputBytes: 16777216, gdalVersion: '3.11.5' },
    join(gis, 'terrain-derivatives/src/backend.py'))
  const receipt = await runner.execute({ tool: 'terrain.derive', args: { dem: 'dem.tif', operation: 'slope',
    output: 'slope.tif', vertical_unit_to_metre: 1 } }, root, signal, identity)
  assert.equal(receipt.output.sha256, hash(await readFile(join(root, 'slope.tif'))))
  await runner.dispose()
})

test('PDAL range filtering reopens a sealed LAS and publishes a new LAS', async () => {
  const { FilterRunner } = await import('../../pointcloud-processing/src/runner.ts')
  const { fixture } = await import('../../pointcloud-processing/tests/fixture.mjs')
  await writeFile(join(root, 'source.las'), fixture())
  const runner = new FilterRunner({}, { python, workspaceRoot: root, maxFileBytes: 1048576, maxPoints: 10000,
    timeoutMs: 30000 }, join(gis, 'pointcloud-processing/src/backend.py'))
  const receipt = await runner.execute({ input: 'source.las', output: 'filtered.las', dimension: 'Z',
    minimum: 2, maximum: 5 }, root, signal, identity)
  assert.equal(receipt.output.sha256, hash(await readFile(join(root, 'filtered.las'))))
  await runner.dispose()
})

test('delivery retains a checkpointed GeoPackage byte for byte across ZIP readback', async () => {
  const path = 'archive.gpkg'
  execFileSync(python, ['-I', '-B', '-c', 'import sqlite3; db=sqlite3.connect("archive.gpkg"); db.execute("create table points(id integer)"); db.close()'], { cwd: root })
  const bytes = await readFile(join(root, path))
  const entries = [{ packagePath: 'data/source.gpkg', sizeBytes: bytes.length, sha256: hash(bytes) }]
  const version = 'single-v1'
  const manifest = JSON.stringify({ schemaId: 'gis-harness/delivery-manifest', schemaVersion: 1,
    version, qc: 'unverified', entries })
  const archive = await withSandbox({ root, worker: join(gis, 'delivery-export/src/zip-worker.py'),
    inputs: [{ path, name: 'member-0', maxBytes: 1048576, sameMount: true, exactBytes: true, sha256: hash(bytes) }],
    inputBytes: 1048576, outputBytes: 1048576, stdoutBytes: 4096,
    destination: { path: 'delivered.zip', directory: false, files: ['archive.zip'] } }, signal, async job => {
    const result = await job.run({ version, entries, manifest, limit: 1048576, used: 0, seconds: 10 })
    await job.readback()
    return JSON.parse(result.stdout)
  })
  assert.equal(archive.sha256, hash(await readFile(join(root, 'delivered.zip'))))
  const extracted = execFileSync(python, ['-I', '-B', '-c',
    'import sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile("delivered.zip").read("data/source.gpkg"))'], { cwd: root })
  assert.deepEqual(extracted, bytes)
})

test('topology checks two approved GeoPackages and preserves source identities', async () => {
  const { TopologyEngine } = await import('../../vector-topology/src/engine.ts')
  const folder = await mkdtemp(join(root, 'topology-'))
  execFileSync(python, ['-I', '-B', '-c', `
import runpy, sys
fixture = runpy.run_path(sys.argv[1])
make, box = fixture['make'], fixture['box']
make('overlap.gpkg', [box(0, 0, 2, 2), box(1, 0, 2, 2)])
make('domain.gpkg', [box(0, 0, 3, 2)])
`, join(gis, 'vector-overlay/tests/fixture.py')], { cwd: folder })
  const engine = new TopologyEngine({ python, workspaceRoot: folder, maxFileBytes: 16777216,
    maxOutputBytes: 2097152, maxFeatures: 100, maxPairs: 1000, maxVertices: 10000, maxIssues: 100, timeoutMs: 30000 })
  const report = await engine.validate({ input: 'overlap.gpkg', layer: 'features', rules: ['must_not_overlap'],
    ruleSetVersion: 'topology-v1', maxIssues: 100, domain: { input: 'domain.gpkg', layer: 'features' } },
  { workspaceRoot: folder, signal, ...identity })
  assert.equal(report.issues[0].area, 2)
  assert.equal(report.sources.input.beforeSha256, hash(await readFile(join(folder, 'overlap.gpkg'))))
  assert.equal(report.sources.domain.afterSha256, hash(await readFile(join(folder, 'domain.gpkg'))))
  await engine.dispose()
})

test('staged OBJ cleanup returns only the verified mesh for host publication', async () => {
  const dir = await mkdtemp(join(root, 'obj-'))
  const output = await mkdtemp(join(root, 'mesh-'))
  await writeFile(join(dir, 'source.obj'), 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')
  const result = JSON.parse(await runStaged({ root: dir, worker: join(gis, '3d-modeling/src/backend.py'),
    stdoutBytes: 65536, output }, signal))
  assert.equal(result.status, 'ok', JSON.stringify(result))
  assert.equal(result.meshSha256, hash(await readFile(join(output, 'mesh.obj'))))
})

test('overlay computes and independently reopens its GeoPackage under the same runner', async () => {
  const { OverlayEngine } = await import('../../vector-overlay/src/engine.ts')
  const folder = await mkdtemp(join(root, 'overlay-'))
  execFileSync(python, ['-I', '-B', join(gis, 'vector-overlay/tests/fixture.py'), folder])
  const engine = new OverlayEngine({ python, workspaceRoot: folder, qgisPrefix: '/usr', qgisVersion: '3.44.12-Solothurn',
    gdalVersion: '3.11.5', geosVersion: '3.14.1', maxFileBytes: 10485760, maxOutputBytes: 10485760, maxFeatures: 1000,
    maxFields: 64, maxComparisons: 100000, timeoutMs: 30000, qcAbsoluteAreaTolerance: 0, qcRelativeAreaTolerance: 0 })
  const result = await engine.overlay('intersection', { input: 'a.gpkg', layer: 'features', overlay: 'b.gpkg',
    overlayLayer: 'features', output: 'out.gpkg' }, { workspaceRoot: folder, signal, ...identity })
  assert.equal(result.qc.readbackPassed, true)
  assert.equal(result.inputs[0].sha256, hash(await readFile(join(folder, 'a.gpkg'))))
  assert.equal(result.output.sha256, hash(await readFile(join(folder, 'out.gpkg'))))
  await engine.dispose()
})

test('delivery checks Session file versions again before publication', async () => {
  const { deliver } = await import('../../delivery-export/src/delivery.ts')
  const { bundle } = await import('../../delivery-export/src/bundle.ts')
  execFileSync(python, ['-I', '-B', '-c', 'from PIL import Image; Image.new("RGB",(5,5)).save("map.png")'], { cwd: root })
  const png = await readFile(join(root, 'map.png'))
  const job = { session: {}, scope: { workspaceRoot: root, sessionId: 'test' }, signal, policy() {}, tick() {},
    deadline: performance.now() + 30000, async current() {}, output: 'map.zip',
    plan: entries => bundle(entries, 'legacy'),
    items: [{ path: 'map.png', size: png.length, sha256: hash(png), packagePath: 'map/map.png',
      mediaType: 'image/png', role: 'recorded-artifact', source: { ...identity, tool: 'map.produce' } }] }
  let version = 0
  const ctx = { workspaceFiles: { async stat(_scope, absolutePath) {
    return { absolutePath, bytes: png.length, version: String(version) }
  } } }
  const config = { maxSourceBytes: 1048576 }
  const result = await deliver(ctx, config, job)
  assert.equal(result.version, 'single-v1')
  assert.equal(result.manifest.packagePath, 'manifest.json')
  assert.equal(result.output.sha256, hash(await readFile(join(root, 'map.zip'))))
  assert.equal(result.usage.sessionBytes, png.length)
  let checks = 0
  await assert.rejects(deliver(ctx, config, { ...job, output: 'changed.zip',
    policy() { if (++checks === 2) ++version } }), { code: 'GIS_DELIVERY_SOURCE_CHANGED' })
  assert.ok(!(await readdir(root)).includes('changed.zip'))
})

test('host scene publication pins resource directories and rejects extra files, links and traversal', async () => {
  const files = {'scene.json':'{}','resources/box.glb':'box'}
  await publishArtifacts(root,'scene',files,signal,()=>{})
  assert.equal(await readFile(join(root,'scene/resources/box.glb'),'utf8'),'box')
  for (const key of ['../escape','resources/../escape','resources/a/b','resources\\box']) {
    await assert.rejects(publishArtifacts(root,'invalid',{[key]:'data'},signal,()=>{}))
  }
  const {rename,symlink} = await import('node:fs/promises')
  for (const mode of ['extra','link']) {
    await assert.rejects(publishArtifacts(root,mode,files,signal,async()=>{
      const stage = (await readdir(root)).find(name=>name.startsWith('.gis-task-'))
      const dir = join(root,stage,'output/resources')
      if (mode==='extra') {
        await writeFile(join(dir,'box.glb'),'b')
        await writeFile(join(dir,'extra.glb'),'ox')
      }
      else {
        await rename(dir,dir+'-old')
        await symlink(join(root,'scene/resources'),dir)
      }
    }),error=>['OUTPUT_CHANGED','PATH_CHANGED'].includes(error.code))
  }
  assert.deepEqual((await readdir(root)).filter(name=>['escape','invalid','extra','link'].includes(name)),[])
})
