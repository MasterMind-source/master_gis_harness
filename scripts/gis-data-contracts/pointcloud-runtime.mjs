import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as Pdal from '../../packages/gis/ext-pdal/lib/index.js'
import * as PointcloudIo from '../../packages/gis/pointcloud-io/lib/index.js'
import * as PointcloudProcessing from '../../packages/gis/pointcloud-processing/lib/index.js'
import * as PointcloudSurface from '../../packages/gis/pointcloud-surface/lib/index.js'
import { fixture } from '../../packages/gis/pointcloud-surface/tests/fixture.mjs'
import { validateHandoff } from './contracts.mjs'
import { nativeHost, toolCaller } from './native-host.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function withProjectedKeys(source) {
  assert.equal(source.readUInt32LE(96), 227)
  const keys = [1, 1, 0, 3, 1024, 0, 1, 1, 3072, 0, 1, 26918, 3076, 0, 1, 9001]
  const record = Buffer.alloc(54 + keys.length * 2)
  record.write('LASF_Projection', 2)
  record.writeUInt16LE(34735, 18)
  record.writeUInt16LE(keys.length * 2, 20)
  keys.forEach((value, i) => record.writeUInt16LE(value, 54 + i * 2))
  const header = Buffer.from(source.subarray(0, 227))
  header.writeUInt32LE(227 + record.length, 96)
  header.writeUInt32LE(1, 100)
  return Buffer.concat([header, record, source.subarray(227)])
}

test('D06 hands authenticated point records to native filtering, DSM and PDAL statistics', async t => {
  const root = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const workspaceRoot = await mkdtemp(join(root, 'd06-'))
  await mkdir(join(workspaceRoot, 'runs'))
  const input = fixture()
  for (let axis = 0; axis < 3; axis++) input.writeDoubleLE([0.5, 0.5, 5][axis], 187 + 16 * axis)
  for (let i = 0; i < 5; i++) input[227 + i * 20 + 14] = 9
  await writeFile(join(workspaceRoot, 'raw.las'), input)

  const ctx = await nativeHost(t, workspaceRoot)
  const pdalBinary = '/usr/bin/pdal'
  const limits = { python: '/usr/bin/python3', workspaceRoot, maxFileBytes: 1048576, timeoutMs: 30000 }
  await ctx.plugin(PointcloudIo, { ...limits, pdalBinary, maxPoints: 100, maxOutputBytes: 1048576 })
  await ctx.plugin(PointcloudProcessing, { ...limits, maxPoints: 100 })
  await ctx.plugin(PointcloudSurface, { ...limits, pdalBinary, pdalVersion: '2.9.3', maxCells: 1000, maxOutputBytes: 1048576 })
  const call = toolCaller(ctx, workspaceRoot, 'pointcloud-handoff')

  const request = { operation: 'inspect', input: 'raw.las', output_dir: 'unused' }
  const inspected = await call('pointcloud.io', request)
  assert.equal(inspected.input.sha256, sha256(input))
  assert.equal(inspected.input.point_count, 5)
  await call('pointcloud.io', { ...request, input: '../raw.las' }, /PATH_DENIED/)

  const filter = { input: inspected.input.path, output: 'filtered.las', dimension: 'Z', minimum: 7, maximum: 20 }
  const filtered = await call('pointcloud.filter', filter)
  assert.equal(filtered.input.sha256, inspected.input.sha256)
  assert.equal(filtered.output.pointCount, 4)
  assert.equal(filtered.provenance.version, '2.9.3')
  await call('pointcloud.filter', { ...filter, output: 'refused.las', maximum: 6 }, /INVALID_ARGUMENT/)
  const filteredBytes = await readFile(join(workspaceRoot, filtered.output.path))
  assert.equal(sha256(filteredBytes), filtered.output.sha256)

  // The synthetic survey defines the reference. The range recipe preserves
  // point records and requires a LAS profile without embedded CRS keys.
  const handoff = {
    schemaVersion: 1, contract: 'D06', horizontalCrs: 'EPSG:26918', verticalDatum: 'NAVD88',
    horizontalUnit: 'm', verticalUnit: 'm', pointCount: filtered.output.pointCount,
    bounds: filtered.output.bounds,
    classes: [...new Set(Array.from({ length: filtered.output.pointCount }, (_, i) => filteredBytes[227 + i * 20 + 15] & 31))],
  }
  validateHandoff(handoff)
  const surface = {
    operation: 'dsm', input: filtered.output.path, output: 'dsm.tif', crs: handoff.horizontalCrs,
    bounds: [0, 0, 10, 10], resolution: 1, radius: 1,
  }
  const dsm = await call('pointcloud.surface', surface)
  assert.equal(dsm.input.sha256, filtered.output.sha256)
  assert.equal(dsm.input.pointCount, handoff.pointCount)
  assert.equal(dsm.qc.readbackPassed, true)
  await call('pointcloud.surface', { ...surface, crs: 'EPSG:4326', output: 'refused.tif' }, /CRS_UNVERIFIED/)

  const tagged = withProjectedKeys(filteredBytes)
  await writeFile(join(workspaceRoot, 'tagged.las'), tagged)
  await ctx.plugin(Pdal, {
    workspaceRoot, binarySha256: sha256(await readFile(pdalBinary)),
    librarySha256: sha256(await readFile('/usr/lib64/libpdalcpp.so.19')),
    datasets: [
      { path: 'tagged.las', sha256: sha256(tagged), source: 'Synthetic survey with declared metre CRS' },
      { path: filtered.output.path, sha256: filtered.output.sha256, source: 'Native range output' },
    ],
  })
  const stats = { recipeId: 'las_xyz_stats_v1', input: 'tagged.las', output: 'statistics' }
  await call('gis_ext_pdal.run', stats)
  const statistics = JSON.parse(await readFile(join(workspaceRoot, 'runs/statistics/statistics.json')))
  assert.equal(statistics.pointCount, handoff.pointCount)
  assert.equal(statistics.crs, handoff.horizontalCrs)
  assert.equal(statistics.horizontalUnit, handoff.horizontalUnit)
  const axes = ['X', 'Y', 'Z'].map(axis => statistics.statistics[axis])
  assert.deepEqual([...axes.map(axis => axis.min), ...axes.map(axis => axis.max)], handoff.bounds)
  await call('gis_ext_pdal.run', { ...stats, input: filtered.output.path, output: 'refused' }, /CRS_REQUIRED/)
})
