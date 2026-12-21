import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { builtinAssetSnapshotDigest, extendedAssetSnapshotDigest, resolveProcessingRecipe } from '../src/recipes.ts'

const python = '/usr/bin/python3'
const executable = '/usr/bin/qgis_process'
const worker = fileURLToPath(new URL('../src/backend.py', import.meta.url))
const engine = fileURLToPath(new URL('../src/hydrology.py', import.meta.url))
const fixture = fileURLToPath(new URL('./hydrology-fixture.py', import.meta.url))
const maxBytes = 16 * 2 ** 20
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const base = { input: 'dem.tif', assetSnapshotDigest: extendedAssetSnapshotDigest }

function runPython(args, cwd) {
  const result = spawnSync(python, ['-I', '-B', ...args], { cwd, encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return result.stdout.trim()
}

test('directory argument validation pins the required files and selects optional outlet points', async () => {
  const args = { ...base, algorithmId: 'hydro:watershed_bundle', output: 'drainage/basin' }
  const required = ['filled_dem.tif', 'flow_dir.tif', 'flow_acc.tif', 'basins.tif', 'streams.gpkg', 'hydro_summary.json']
  const plain = await resolveProcessingRecipe(args)
  assert.deepEqual(plain.directoryFiles.map(file => file.relativePath), required)
  const outlets = await resolveProcessingRecipe({ ...args, parameters: { INCLUDE_OUTLETS: true } })
  assert.deepEqual(outlets.directoryFiles.map(file => file.relativePath), [...required, 'outlets.gpkg'])
  for (const [change, code] of [
    [{ output: '../basin' }, 'PATH_DENIED'],
    [{ input: 'drainage/basin/source.tif' }, 'OUTPUT_EXISTS'],
    [{ output: 'dem.tif' }, 'OUTPUT_EXISTS'],
    [{ parameters: { STREAM_THRESHOLD: 0 } }, 'INVALID_PARAMETERS'],
    [{ parameters: { STREAM_THRESHOLD: 262145 } }, 'INVALID_PARAMETERS'],
    [{ parameters: { INCLUDE_OUTLETS: 'true' } }, 'INVALID_PARAMETERS'],
    [{ parameters: { OUTPUT: 'elsewhere' } }, 'INVALID_PARAMETERS'],
  ]) await assert.rejects(resolveProcessingRecipe({ ...args, ...change }), { code })
})

test('hydrology publishes focused products and refuses damaged directories before committing', {
  skip: process.platform !== 'linux' || !existsSync(python) || !existsSync(executable) || !existsSync('/usr/bin/bwrap'),
}, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'qgis-hydro-'))
  const root = join(temporary, 'workspace')
  const oldBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(temporary, 'resources.sqlite')
  t.after(async () => {
    if (oldBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = oldBroker
    await rm(temporary, { force: true, recursive: true })
  })
  await mkdir(root)
  const dem = join(root, base.input)
  runPython([fixture, 'create', dem], temporary)
  const source = await readFile(dem)
  const version = runPython(['-c', 'from qgis.core import Qgis; print(Qgis.QGIS_VERSION)'], temporary)
  const executableSha256 = digest(await readFile(executable))

  async function invoke(args, replacement) {
    const request = await resolveProcessingRecipe(args)
    const destination = request.directoryFiles
      ? { path: request.output, directory: true, files: request.directoryFiles.map(file => file.relativePath) }
      : { path: request.output, directory: false, files: [request.outputName] }
    const resources = replacement ? request.resources.map(file => file === engine ? replacement : file) : request.resources
    return withSandbox({ root, worker, python, resources, inputs: [{ path: args.input, name: request.sourceName, maxBytes }],
      inputBytes: maxBytes, outputBytes: maxBytes, stdoutBytes: 65536, destination }, AbortSignal.timeout(30_000), async job => {
      const reply = await job.run({ args, executable, executableSha256, version, sessionId: 'hydro-test', callId: args.output,
        assetSnapshotDigest: request.assetSnapshotDigest, builtinDigest: builtinAssetSnapshotDigest,
        recipeSha256: request.recipeSha256, parameters: request.parameters })
      const receipt = JSON.parse(reply.stdout)
      if (receipt.status === 'error') throw Object.assign(new Error(receipt.message), { code: receipt.code })
      assert.equal(receipt.success, true)
      assert.equal(receipt.qc.status, 'PASS')
      const files = request.directoryFiles ? receipt.output.files : [{ ...receipt.output, relative_path: request.outputName }]
      assert.deepEqual(files.map(file => file.relative_path).sort(), destination.files.slice().sort())
      for (const file of files) {
        assert.equal(file.sha256, reply.outputs[file.relative_path].sha256)
        assert.equal(file.bytes ?? file.sizeBytes, reply.outputs[file.relative_path].bytes)
      }
      return receipt.output
    })
  }

  const bundle = await invoke({ ...base, algorithmId: 'hydro:watershed_bundle', output: 'bundle',
    parameters: { STREAM_THRESHOLD: 3 } })
  const bundleDirectory = join(root, 'bundle')
  assert.equal(bundle.files.length, 6)
  assert(!existsSync(join(bundleDirectory, 'outlets.gpkg')))
  const independentlyRead = JSON.parse(runPython([fixture, 'inspect', bundleDirectory], temporary))
  assert.deepEqual(bundle.files.find(file => file.format === 'json').readback, independentlyRead)
  for (const file of bundle.files) {
    const data = await readFile(join(bundleDirectory, file.relative_path))
    assert.equal(file.bytes, data.length)
    assert.equal(file.sha256, digest(data))
  }
  const routing = await invoke({ ...base, algorithmId: 'hydro:flow_routing', output: 'routing' })
  for (const file of routing.files) assert.equal(file.sha256, bundle.files.find(entry => entry.relative_path === file.relative_path).sha256)
  const fill = await invoke({ ...base, algorithmId: 'hydro:fill_sinks', output: 'fill.tif' })
  assert.equal(fill.sha256, bundle.files.find(entry => entry.relative_path === 'filled_dem.tif').sha256)
  const streams = await invoke({ ...base, algorithmId: 'hydro:stream_network', output: 'network.gpkg',
    parameters: { STREAM_THRESHOLD: 3 } })
  assert.equal(streams.featureCount, independentlyRead.stream_count)
  assert.equal(streams.sha256, bundle.files.find(entry => entry.relative_path === 'streams.gpkg').sha256)

  const original = await readFile(engine, 'utf8')
  const faults = [
    ['corrupt', "paths['flow_acc.tif'].write_bytes(b'invalid GeoTIFF')", /^QC_FAILED$/],
    ['datum', "with gdal.Open(str(paths['filled_dem.tif']), gdal.GA_Update) as data:\n        data.SetMetadataItem('VERTICAL_DATUM', 'EGM96')", /^QC_FAILED$/],
    ['missing', "paths['flow_acc.tif'].unlink()", /^QC_FAILED$/],
    ['symlink', "paths['flow_acc.tif'].unlink()\n    paths['flow_acc.tif'].symlink_to(paths['flow_dir.tif'])", /^PATH_DENIED$/],
    ['extra', "(paths['flow_acc.tif'].parent / 'extra.tif').write_bytes(b'extra')", /^QC_FAILED$/],
    ['empty', "paths['flow_acc.tif'].write_bytes(b'')", /^(LIMIT_EXCEEDED|BUDGET_EXCEEDED)$/],
    ['oversized', "with paths['flow_acc.tif'].open('r+b') as file:\n        file.truncate(16 * 2**20 + 1)", /^(LIMIT_EXCEEDED|BUDGET_EXCEEDED)$/],
    ['summary', "paths['hydro_summary.json'].write_text('{\"basin_count\": 1}')", /^QC_FAILED$/],
  ]
  const published = (await readdir(root)).sort()
  for (const [name, mutation, code] of faults) {
    const folder = join(temporary, name)
    await mkdir(folder)
    const replacement = join(folder, 'hydrology.py')
    await writeFile(replacement, original + '\n\n_original_execute = execute\n'
      + 'def execute(source, srs, version, paths, parameters, max_features, require):\n'
      + '    _original_execute(source, srs, version, paths, parameters, max_features, require)\n'
      + '    ' + mutation + '\n')
    await assert.rejects(invoke({ ...base, algorithmId: 'hydro:watershed_bundle', output: name,
      parameters: { STREAM_THRESHOLD: 3 } }, replacement), { code })
    assert.deepEqual((await readdir(root)).sort(), published)
    assert.deepEqual(await readFile(dem), source)
  }
})
