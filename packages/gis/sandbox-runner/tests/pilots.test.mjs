/** Exercise the five adapters through their registered tools and real isolated workers. */
import { test, before, after } from 'node:test'
import './isolated-broker.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply as spectral } from '../../rs-spectral/src/index.ts'
import { apply as pdal } from '../../ext-pdal/src/index.ts'
import { apply as geometry } from '../../vector-geometry/src/index.ts'
import { apply as coordinate } from '../../coordinate/src/index.ts'
import { apply as centroids } from '../../ext-qgis-processing/src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'gis-wp22-'))
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const python = '/usr/bin/python3'
const session = { id: 'pilot', header: { cwd: root } }
const source = { input: 'polygon.gpkg', layer: 'features' }
before(() => execFileSync(python, ['-I', '-B', join(import.meta.dirname, 'fixtures.py')], { cwd: root }))
after(() => rmSync(root, { recursive: true, force: true }))

async function run(apply, config, name, args) {
  const tools = new Map()
  const dispose = []
  const ctx = {
    get: () => undefined, plugin: async () => {}, effect: create => dispose.push(create()),
    sessions: { get: () => session }, sandboxPolicy: { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  }
  try {
    await apply(ctx, { workspaceRoot: root, ...(apply === spectral ? {} : { timeoutMs: 30000, python }), ...config })
    const exec = { agent: { id: session.id, session }, callId: name, signal: AbortSignal.timeout(30000) }
    const tool = tools.get(name)
    const receipt = await tool.execute(args, exec)
    const destination = join(root, apply === pdal ? 'runs' : '', args.output)
    const fingerprint = () => apply === spectral || apply === pdal
      ? readdirSync(destination).sort().map(file => sha(join(destination, file)))
      : sha(destination)
    const before = fingerprint()
    console.log(JSON.stringify({ tool: name, sha256: before }))
    await assert.rejects(tool.execute(args, exec), { code: apply === spectral ? 'OUTPUT_CONFLICT' : 'OUTPUT_EXISTS' })
    assert.deepEqual(fingerprint(), before)
    return receipt
  } finally {
    for (const close of dispose.reverse()) await close()
    assert.equal(tools.size, 0)
    for (const dir of [root, join(root, 'runs')]) assert(!readdirSync(dir).some(file => file.startsWith('.gis-task-')))
  }
}

test('rs-spectral commits the index, summary and receipt together', async () => {
  const asset = { path: 'assets/a.tif', sha256: sha(join(root, 'assets/a.tif')) }
  const file = join(root, 'assets/a.json')
  writeFileSync(file, JSON.stringify({ schema_id: 'gis-harness/surface-reflectance-input@1.0',
    raster_ref: asset.path, raster_sha256: asset.sha256, quantity: 'SURFACE_REFLECTANCE', unit: '1',
    encoding: 'PHYSICAL_VALUES', pixel_qa: 'UNVERIFIED', source: 'synthetic', license: 'CC0', sensor: 'test',
    roles: { green: { band: 1, wavelengths_nm: [510, 540] }, nir: { band: 2, wavelengths_nm: [760, 830] } } }))
  const assets = [{ ...asset, declaration: { path: 'assets/a.json', sha256: sha(file) } }]
  const result = await run(spectral, { assets }, 'raster.spectral_index', { input: asset.path, output: 'runs/index',
    index: 'NDWI_MCFEETERS', formulaVersion: 'mcfeeters-1996-v1', bandMap: { green: 1, nir: 2 } })
  assert.equal(result.counts.valid, 4)
  const receipt = JSON.parse(readFileSync(join(root, 'runs/index/receipt.json')))
  for (const [file, identity] of Object.entries(receipt.outputs)) assert.equal(identity.sha256, sha(join(root, 'runs/index', file)))
  assert.deepEqual(readdirSync(join(root, 'runs/index')).sort(), ['ndwi.tif', 'receipt.json', 'summary.json'])
})

test('coordinate independently reopens the reprojected GeoPackage', async () => {
  const result = await run(coordinate, { projDatabase: '/usr/share/proj/proj.db' }, 'vector.reproject',
    { ...source, output: 'reproject.gpkg', targetCrs: 'EPSG:4326' })
  assert.equal(result.qc.passed, true)
  assert.equal(result.output.sha256, sha(join(root, 'reproject.gpkg')))
  assert.equal(result.input.sha256, sha(join(root, source.input)))
})

test('ext-qgis-processing invokes the approved CLI in one namespace', async () => {
  const executable = '/usr/bin/qgis_process'
  const result = await run(centroids, { executable, executableSha256: sha(executable), backendVersion: '3.44.12-Solothurn' },
    'gis_ext_qgis_processing.run', { ...source, output: 'centroids.gpkg', algorithmId: 'native:centroids', allParts: false })
  assert.equal(result.output.featureCount, 1)
  assert.equal(result.output.sha256, sha(join(root, 'centroids.gpkg')))
})

test('vector-geometry validates the staged output in a second worker', async () => {
  const result = await run(geometry, { maxFileBytes: 2**24, maxOutputBytes: 2**24, maxFields: 128, maxFeatures: 1000,
    maxVertices: 100000, maxTotalVertices: 200000, maxMemoryBytes: 2**31 }, 'vector.geometry.measure',
  { ...source, output: 'measure.gpkg', measures: ['area'], measurementMode: 'planar_projected', unit: 'metre', includePerFeature: true })
  assert.equal(result.qc.readbackPassed, true)
  assert.equal(result.output.sha256, sha(join(root, 'measure.gpkg')))
})

test('ext-pdal checks the secondary process and publishes only statistics and receipt', async () => {
  const datasets = [{ path: 'a.las', sha256: sha(join(root, 'a.las')), source: 'synthetic' }]
  const result = await run(pdal, { datasets, maxInputBytes: 1048576, maxPoints: 10, binarySha256: sha('/usr/bin/pdal'),
    librarySha256: sha('/usr/lib64/libpdalcpp.so.19') }, 'gis_ext_pdal.run',
  { recipeId: 'las_xyz_stats_v1', input: 'a.las', output: 'stats' })
  assert.equal(result.statistics.X.mean, 10.5)
  const receipt = JSON.parse(readFileSync(join(root, 'runs/stats/receipt.json')))
  assert.equal(result.receiptSha256, sha(join(root, 'runs/stats/receipt.json')))
  assert.equal(receipt.artifact.sha256, sha(join(root, 'runs/stats/statistics.json')))
  assert.deepEqual(readdirSync(join(root, 'runs/stats')).sort(), ['receipt.json', 'statistics.json'])
})
