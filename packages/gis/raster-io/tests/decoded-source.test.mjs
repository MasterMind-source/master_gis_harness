/** Inspect the decoded artifact through the sandbox and verify its bound digest. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { Inspector } from '../src/runner.ts'
import { parameters } from '../src/schema.ts'

test('inspect accepts a decoded envelope and refuses vector artifacts and replaced bytes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'decoded-inspect-'))
  const python = process.env.GIS_TEST_PYTHON ?? '/usr/bin/python3'
  const broker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(cwd, 'broker.sqlite')
  t.after(() => {
    if (broker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = broker
  })
  const runner = new Inspector(undefined, {
    python, trustedRoots: [cwd], maxFileBytes: 64 * 2 ** 20, maxCells: 10_000_000,
    memoryBytes: 2 ** 30, memoryTierGiB: 1, stagingBytes: 256 * 2 ** 20, timeoutMs: 30_000,
  }, fileURLToPath(new URL('../src/backend.py', import.meta.url)),
  fileURLToPath(new URL('../../raster-runtime/runtime.py', import.meta.url)))
  t.after(async () => { await runner.dispose(); await rm(cwd, { recursive: true, force: true }) })
  const bytes = await readFile(new URL('./data/public/byte.tif', import.meta.url))
  const file = { path: 'data.tif', sha256: createHash('sha256').update(bytes).digest('hex'), size_bytes: bytes.length }
  await writeFile(join(cwd, file.path), bytes)
  const metadata = { artifact_kind: 'geotiff', source_metadata: { input_path: 'scene.cog.tif', overview: 'base' } }
  const envelope = { format: 'cog', value: metadata, files: [file] }
  assert.deepEqual(validateJsonSchemaValue(parameterSchemaSpecToJsonSchema(parameters), { input: envelope }), [])
  const inspect = input => runner.inspect(input, cwd, AbortSignal.timeout(30_000))
  const result = await inspect(envelope)
  assert.deepEqual(result.decodedSources, [{ path: file.path, sha256: file.sha256, artifact_kind: 'geotiff', format: 'cog', metadata }])
  assert.equal(result.files[0].sha256, file.sha256)
  await assert.rejects(inspect({ ...envelope, value: { artifact_kind: 'geoparquet' } }), { code: 'INVALID_ARTIFACT_KIND' })
  await assert.rejects(inspect({ artifact_kind: 'geotiff', ...file, sha256: 'f'.repeat(64) }), { code: 'DECODED_SOURCE_CHANGED' })
})
