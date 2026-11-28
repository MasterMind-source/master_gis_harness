/** Run the package's native GDAL worker against a public GeoTIFF. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const run = promisify(execFile)
const python = process.env.GIS_TEST_PYTHON || '/usr/bin/python3.14'
const fixture = new URL('../../raster-grid/tests/data/public/byte.tif', import.meta.url)
const runtime = new URL('../../raster-runtime/runtime.py', import.meta.url)
const backend = new URL('../src/backend.py', import.meta.url)
const env = { ...process.env, GDAL_DRIVER_PATH: 'disable', GDAL_PYTHON_DRIVER_PATH: 'disable', GDAL_CONFIG_FILE: '/dev/null', PROJ_NETWORK: 'OFF', PYTHONPATH: '', PYTHONNOUSERSITE: '1' }

test('native GDAL runtime computes a real GeoTIFF and enforces trusted roots', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'raster-algebra-native-'))
  try {
    const tempRoot = join(root, 'private')
    const jobPath = join(root, 'job.json')
    await mkdir(tempRoot)
    await writeFile(join(root, 'input.tif'), await readFile(fixture))
    const limits = { maxFileBytes: 67108864, maxCells: 10000000, memoryBytes: 1073741824, maxTempBytes: 268435456, timeoutMs: 30000 }
    const request = { tool: 'raster.algebra', inputs: [{ id: 'a', path: 'input.tif', band: 1 }], expression: 'a + 1', output: 'output', outputType: 'UInt16', outputNoData: { value: 65535 }, maskMode: 'all_inputs_valid', explicitMask: null, blockSize: 128 }
    const job = { request, root, trustedRoots: [root], tempRoot, limits, context: { sessionId: 'native-test', callId: 'algebra' } }
    await writeFile(jobPath, JSON.stringify(job))
    const result = JSON.parse((await run(python, ['-I', '-B', runtime.pathname, '--backend', backend.pathname, '--job', jobPath], { cwd: root, env, maxBuffer: 1048576 })).stdout)
    assert.equal(result.success, true, JSON.stringify(result))
    assert.equal(result.tool, 'raster.algebra')
    assert.equal(result.qc.readbackVerified, true)
    assert.equal(result.qc.inputHashesVerified, true)
    assert.equal(result.output.path, 'output/image.tif')
    assert.equal(result.qc.valid, 400)
    const probe = await run(python, ['-I', '-B', '-c', `from osgeo import gdal; ds=gdal.Open(${JSON.stringify(join(root, 'output/image.tif'))}); assert (ds.RasterXSize,ds.RasterYSize,ds.GetRasterBand(1).DataType)==(20,20,2); print('native geotiff: 20x20 UInt16')`], { cwd: root, env, maxBuffer: 4096 })
    assert.match(probe.stdout, /native geotiff: 20x20 UInt16/)
    await writeFile(jobPath, JSON.stringify({ ...job, request: { ...request, inputs: [{ ...request.inputs[0], path: '../input.tif' }], output: 'denied' }, context: { sessionId: 'native-test', callId: 'denied' } }))
    const refusal = JSON.parse((await run(python, ['-I', '-B', runtime.pathname, '--backend', backend.pathname, '--job', jobPath], { cwd: root, env, maxBuffer: 4096 })).stdout)
    assert.equal(refusal.success, false)
    assert.equal(refusal.code, 'PATH_DENIED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
