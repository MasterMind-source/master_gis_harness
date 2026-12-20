import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../src/index.ts'

test('IDW checks the reviewed GeoParquet digest and advertises the approved operator route', async t => {
  const root = await mkdtemp(join(tmpdir(), 'idw-decoded-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = Buffer.from('test snapshot')
  await writeFile(join(root, 'points.parquet'), bytes)
  let tool
  const ctx = {
    effect: callback => callback(),
    tools: { register: definition => { tool = definition; return () => {} } },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) },
    workspaceFiles: {
      stat: async (_, absolutePath) => ({ absolutePath, bytes: bytes.length, version: 'source-version' }),
      readBytes: async (_, absolutePath, { range }) =>
        ({ absolutePath, offset: range.offset, data: bytes, version: 'source-version' }),
    },
  }
  apply(ctx, { python: '/usr/bin/python3', trustedRoots: [root], maxFileBytes: 4096, maxSamples: 16, maxCells: 64,
    maxHullChecks: 1024, memoryBytes: 2 ** 30, maxOutputBytes: 4096, timeoutMs: 5000 })
  assert.match(tool.description, /gis_extension_run_operator with capability_tag stat\.interpolation/)
  const request = {
    input: { value: { artifact_kind: 'geoparquet' }, files: [{ path: 'points.parquet', sha256: 'a'.repeat(64) }] },
    outputDir: 'out', layer: 'points', valueField: 'value', method: 'idw', crs: 'EPSG:26910', extent: [0, 0, 4, 4],
    cellSize: 1, valueUnit: 'm', observationSupport: 'one survey', duplicatePolicy: 'reject', missingPolicy: 'reject',
    missingSentinels: [], extrapolation: 'inside_hull_only', idw: { power: 2, neighbors: 1, maxPoints: 4, radius: 10 },
    validation: { scheme: 'spatial_block', folds: 3, blockSize: 1, seed: 0 },
  }
  const session = { id: 'session', header: { cwd: root } }
  const exec = { agent: { id: session.id, session }, signal: AbortSignal.timeout(5000) }
  await assert.rejects(tool.execute(request, exec), { code: 'INPUT_CHANGED' })
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await assert.rejects(tool.execute({ ...request, input: { artifact_kind: 'parquet', path: 'points.parquet', sha256 } }, exec),
    { code: 'INVALID_ARTIFACT_KIND' })
})
