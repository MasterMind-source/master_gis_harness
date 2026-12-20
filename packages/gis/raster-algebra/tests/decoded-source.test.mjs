/** Bind decoded raster bands to their verified byte hashes before evaluating an expression. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { AlgebraRunner } from '../src/runner.ts'
import { algebraParameters } from '../src/schema.ts'

test('algebra propagates decoded band source metadata and rejects non-GeoTIFF and digest changes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'decoded-algebra-'))
  const broker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(cwd, 'broker.sqlite')
  t.after(() => {
    if (broker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = broker
  })
  const runner = new AlgebraRunner(undefined, {
    python: process.env.GIS_TEST_PYTHON ?? '/usr/bin/python3', trustedRoots: [cwd], maxFileBytes: 64 * 2 ** 20,
    maxCells: 10_000_000, maxTempBytes: 256 * 2 ** 20, memoryBytes: 2 ** 30,
    memoryTierGiB: 1, stagingBytes: 256 * 2 ** 20, timeoutMs: 30_000,
  }, fileURLToPath(new URL('../src/backend.py', import.meta.url)),
  fileURLToPath(new URL('../../raster-runtime/runtime.py', import.meta.url)))
  t.after(async () => { await runner.dispose(); await rm(cwd, { recursive: true, force: true }) })
  const bytes = await readFile(new URL('./data/public/byte.tif', import.meta.url))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await writeFile(join(cwd, 'data.tif'), bytes)
  const source_metadata = { input_path: 'data.zarr', variable: 'temperature' }
  const file = { path: 'data.tif', sha256 }
  const artifact = { artifact_kind: 'geotiff', source_metadata, files: [file] }
  const band = { id: 'a', band: 1, path: artifact }
  const request = { tool: 'raster.algebra', inputs: [band], expression: 'a+1', output: 'algebra',
    outputType: 'UInt16', outputNoData: { value: 65535 }, explicitMask: null, maskMode: 'all_inputs_valid', blockSize: 128 }
  assert.deepEqual(validateJsonSchemaValue(parameterSchemaSpecToJsonSchema(algebraParameters), Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'tool'))), [])
  const execute = args => runner.execute(args, cwd, AbortSignal.timeout(30_000), { sessionId: 'test', callId: 'decoded' })
  const receipt = await execute(request)
  assert.equal(receipt.qc.valid, 400)
  assert.deepEqual(receipt.decodedSources, [{ ...file, artifact_kind: 'geotiff', source_metadata }])
  assert.deepEqual(JSON.parse(await readFile(join(cwd, receipt.manifest), 'utf8')), receipt)
  await assert.rejects(execute({ ...request, inputs: [{ ...band, path: { ...artifact, artifact_kind: 'geoparquet' } }] }),
    { code: 'INVALID_ARTIFACT_KIND' })
  await assert.rejects(execute({ ...request, output: 'refused', inputs: [
    { ...band, path: { ...artifact, files: [{ ...file, sha256: 'f'.repeat(64) }] } },
  ] }), { code: 'DECODED_SOURCE_CHANGED' })
  await assert.rejects(readFile(join(cwd, 'refused/manifest.json')), { code: 'ENOENT' })
})
