import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import WorkspaceFiles from '@deepseek-ai/dsh-api-workspace-files'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Interpolation from '../../packages/gis/stat-interpolation/lib/index.js'
import { nativeHost, toolCaller } from './native-host.mjs'

test('D07 native interpolation rejects geographic coordinates before publishing', async t => {
  const workspaceRoot = await mkdtemp(join(resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR), 'd07-interpolation-'))
  const input = 'metric.gpkg'
  const geographic = 'geographic.gpkg'
  await copyFile(resolve(process.env.GIS_INTERPOLATION_FIXTURE), join(workspaceRoot, input))
  execFileSync('/usr/bin/python3', ['-I', '-B', '-c',
    'import sys; from osgeo import gdal; gdal.UseExceptions(); gdal.VectorTranslate(sys.argv[2], sys.argv[1], dstSRS="EPSG:4326").Close()',
    join(workspaceRoot, input), join(workspaceRoot, geographic)])
  const ctx = await nativeHost(t, workspaceRoot)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: workspaceRoot })
  await ctx.plugin(WorkspaceFiles)
  await ctx.plugin(Interpolation, {
    python: '/usr/bin/python3', trustedRoots: [workspaceRoot], maxFileBytes: 16777216,
    maxSamples: 64, maxCells: 10000, maxHullChecks: 400000, maxOutputBytes: 8388608,
    memoryBytes: 2147483648, timeoutMs: 30000,
  })
  const call = toolCaller(ctx, workspaceRoot, 'interpolation-handoff')
  const args = {
    input, outputDir: 'interpolation', layer: 'samples', valueField: 'elevation_m', method: 'idw',
    crs: 'EPSG:26918', extent: [168000, 3963200, 168960, 3964160], cellSize: 10, valueUnit: 'm',
    observationSupport: 'Sixteen USGS 3DEP pixel centre samples',
    duplicatePolicy: 'reject', missingPolicy: 'reject', missingSentinels: [], extrapolation: 'inside_hull_only',
    idw: { power: 2, neighbors: 2, maxPoints: 12, radius: 960 },
    validation: { scheme: 'spatial_block', folds: 4, blockSize: 240, seed: 0 },
  }
  await call('spatial.interpolate', { ...args, input: geographic, outputDir: 'refused-geographic' }, /INPUT_CRS/)
  await call('spatial.interpolate', { ...args, crs: 'EPSG:4326', outputDir: 'refused-request' }, /INTERPOLATION_PARAMETER/)
  assert.deepEqual((await readdir(workspaceRoot)).sort(), [geographic, input])
  const value = await call('spatial.interpolate', args)
  assert(value.validCells > 0)
})
