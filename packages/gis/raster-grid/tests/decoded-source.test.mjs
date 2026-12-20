/** Pass decoded artifacts as grid inputs and preserve source metadata in the manifest. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { GridRunner } from '../src/runner.ts'
import { warpParameters } from '../src/schema.ts'

test('grid preparation binds decoded target and reference before publishing', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'decoded-grid-'))
  const broker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(cwd, 'broker.sqlite')
  t.after(() => {
    if (broker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = broker
  })
  const runner = new GridRunner(undefined, {
    python: process.env.GIS_TEST_PYTHON ?? '/usr/bin/python3', trustedRoots: [cwd], maxFileBytes: 64 * 2 ** 20,
    maxCells: 10_000_000, maxBands: 8, maxTempBytes: 256 * 2 ** 20, memoryBytes: 2 ** 30,
    warpMemoryBytes: 16 * 2 ** 20, memoryTierGiB: 1, stagingBytes: 256 * 2 ** 20, timeoutMs: 30_000,
    gridTolerancePixels: 1e-9,
  }, fileURLToPath(new URL('../src/backend.py', import.meta.url)),
  fileURLToPath(new URL('../../raster-runtime/runtime.py', import.meta.url)))
  t.after(async () => { await runner.dispose(); await rm(cwd, { recursive: true, force: true }) })
  const bytes = await readFile(new URL('./data/public/byte.tif', import.meta.url))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await writeFile(join(cwd, 'data.tif'), bytes)
  const source_metadata = { input_path: 'weather.nc4', variable: 'temperature' }
  const reference = { artifact_kind: 'geotiff', path: 'data.tif', sha256, source_metadata }
  const input = { format: 'netcdf', value: { artifact_kind: 'geotiff', source_metadata }, files: [{ path: 'data.tif', sha256 }] }
  const request = { tool: 'raster.warp_to_grid', input, reference, output: 'warped',
    coverage: 'require-full', resampling: 'nearest', dataKind: 'continuous' }
  assert.deepEqual(validateJsonSchemaValue(parameterSchemaSpecToJsonSchema(warpParameters), Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'tool'))), [])
  const execute = args => runner.execute(args, cwd, AbortSignal.timeout(30_000), { sessionId: 'test', callId: 'decoded' })
  const receipt = await execute(request)
  assert.deepEqual(receipt.decodedSources[0], reference)
  assert.deepEqual(receipt.decodedSources[1].metadata, input.value)
  assert.deepEqual(JSON.parse(await readFile(join(cwd, receipt.output.manifest), 'utf8')), receipt)
  await assert.rejects(execute({ ...request, reference: { ...reference, artifact_kind: 'geoparquet' } }),
    { code: 'INVALID_ARTIFACT_KIND' })
  await assert.rejects(execute({ ...request, output: 'refused', reference: { ...reference, sha256: 'f'.repeat(64) } }),
    { code: 'DECODED_SOURCE_CHANGED' })
  await assert.rejects(readFile(join(cwd, 'refused/manifest.json')), { code: 'ENOENT' })
})
