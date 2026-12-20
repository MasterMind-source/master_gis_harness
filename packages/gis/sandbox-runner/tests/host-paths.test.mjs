/** Host admission checks run without launching a worker or requiring a local OCI image. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { test } from 'node:test'
import { snapshotBytes } from '../../data-preview/src/preview.ts'
import { GdalOgrRunner } from '../../ext-gdal-ogr/src/runner.ts'
import { ComplianceRunner } from '../../map-compliance/src/runner.ts'
import { ProductionRunner } from '../../map-production/src/runner.ts'
import { SpatialJoinEngine } from '../../spatial-join/src/engine.ts'

const python = '/usr/bin/python3'
const limits = { python, memoryBytes: 2 ** 31, timeoutMs: 60_000, maxFileBytes: 1024, maxOutputBytes: 1024 }
const root = await realpath(tmpdir())

test('map workers keep POSIX runtime paths separate from host authorization roots', () => {
  const config = { ...limits, qgisPrefix: '/usr', qgisVersion: '3.44.12-Solothurn', maxZones: 16, trustedRoots: [root] }
  for (const create of [
    overrides => new ProductionRunner({}, { ...config, ...overrides }, 'backend.py'),
    overrides => new ComplianceRunner({ ...config, ...overrides }, 'backend.py'),
  ]) {
    assert.doesNotThrow(() => create({}))
    for (const invalid of [{ python: 'D:\\python.exe' }, { qgisPrefix: '/usr/../opt' }, { trustedRoots: [parse(root).root] }]) {
      assert.throws(() => create(invalid), { code: 'CONTRACT' })
    }
  }
})

test('GDAL accepts a nested host workspace and rejects a sibling with the same prefix', async () => {
  const config = { ...limits, workspaceRoot: root, gdalVersion: '3.11.5', maxFeatures: 10, maxCells: 10 }
  assert.throws(() => new GdalOgrRunner({}, { ...config, python: 'C:\\python.exe' }, 'backend.py'), { code: 'CONTRACT' })
  const runner = new GdalOgrRunner({}, config, 'backend.py')
  const execute = path => runner.execute({}, path, AbortSignal.abort(), {})
  await assert.rejects(execute(join(root, 'session')), { code: 'CANCELLED' })
  await assert.rejects(execute(root + '-other'), { code: 'PATH_DENIED' })
})

test('preview and spatial join walk a nested workspace from its volume root', async t => {
  const workspace = await mkdtemp(join(root, 'gis-paths-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const session = join(workspace, 'map 1')
  await mkdir(session)
  await writeFile(join(session, 'a.gpkg'), 'snapshot')
  const snapshot = await snapshotBytes(workspace, session, 'a.gpkg')
  assert.equal(snapshot.bytes.toString(), 'snapshot')
  await assert.rejects(snapshotBytes(workspace, session, '../a.gpkg'), { code: 'OUTSIDE_WORKSPACE' })
  await writeFile(join(session, 'a.gpkg-wal'), '')
  await assert.rejects(snapshotBytes(workspace, session, 'a.gpkg'), { code: 'BUSY_DATASET' })
  const engine = new SpatialJoinEngine({ ...limits, workspaceRoot: workspace, maxFeatures: 10,
    maxFields: 10, maxPairs: 10, maxCandidates: 10, maxOutputRows: 10 })
  const input = { input: 'a.gpkg', layer: 'points' }
  const exec = { workspaceRoot: session, callId: 'join', sessionId: 'map', signal: AbortSignal.timeout(5000) }
  await assert.rejects(engine.relate({ a: input, b: input, mode: 'relation_join', predicate: 'intersects',
    output: 'a.gpkg' }, exec), { code: 'OUTPUT_EXISTS' })
  await assert.rejects(engine.relate({}, { ...exec, workspaceRoot: root }), { code: 'WORKSPACE' })
})
