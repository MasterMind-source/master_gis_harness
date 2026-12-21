/** The documented host manifest must verify in the default conversion sandbox. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Converter } from '../src/runner.ts'

test('a measured default runtime imports complete Shapefiles and refuses missing companions and identity drift', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'shapefile-runtime-'))
  const python = '/usr/bin/python3'
  const src = join(import.meta.dirname, '..', 'src')
  const manifest = join(cwd, 'runtime.json')
  const ctx = new Context()
  const converter = new Converter(ctx, { python, runtimeManifest: manifest, workspaceRoot: cwd, timeoutMs: 30_000,
    maxFileBytes: 32 * 2 ** 20, maxBatchBytes: 64 * 2 ** 20, maxOutputBytes: 32 * 2 ** 20,
    maxFeatures: 1000, maxCells: 1024 }, join(src, 'backend.py'))
  t.after(async () => {
    await converter.dispose()
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  execFileSync(python, ['-IB', join(src, 'runtime.py'), '--output', manifest], { cwd, timeout: 20_000 })
  execFileSync(python, ['-IB', '-c', `
from osgeo import ogr, osr
srs = osr.SpatialReference()
srs.ImportFromEPSG(32618)
with ogr.GetDriverByName('ESRI Shapefile').CreateDataSource('test.shp') as data:
    layer = data.CreateLayer('test', srs, ogr.wkbPoint)
    layer.CreateField(ogr.FieldDefn('name', ogr.OFTString))
    row = ogr.Feature(layer.GetLayerDefn())
    row.SetField('name', 'example')
    row.SetGeometry(ogr.CreateGeometryFromWkt('POINT (500000 4500000)'))
    assert layer.CreateFeature(row) == 0
`], { cwd, timeout: 10_000 })
  const args = { items: [{ id: 'one', profile: 'vector_shp_to_gpkg', input: 'test.shp', layer: 'test', outputStem: 'test' }],
    lossPolicy: 'reject', failurePolicy: 'atomic_batch' }
  const convert = outputDir => converter.convert({ ...args, outputDir },
    { cwd, signal: AbortSignal.timeout(30_000), sessionId: 'shape', callId: outputDir })
  const result = await convert('complete')
  assert.equal(result.items[0].outputMetadata.featureCount, 1)
  assert.deepEqual(await readdir(join(cwd, 'complete')), ['receipt.json', 'test.gpkg'])
  for (const ext of ['shx', 'dbf', 'prj']) {
    const sidecar = join(cwd, 'test.' + ext)
    const held = join(cwd, 'held')
    await rename(sidecar, held)
    const receipt = await convert('missing-' + ext).catch(error => error)
    assert.equal(receipt.code, ext === 'prj' ? 'INPUT_GROUP_INCOMPLETE' : 'MISSING_SIDECAR')
    if (ext === 'prj') assert.match(receipt.message, /same-stem \.prj/u)
    assert.ok(!(await readdir(cwd)).includes('missing-' + ext))
    await rename(held, sidecar)
  }
  const drift = JSON.parse(await readFile(manifest, 'utf8'))
  drift.files[0].sha256 = '0'.repeat(64)
  await writeFile(manifest, JSON.stringify(drift))
  await assert.rejects(convert('drift'), { code: 'VERSION_UNSUPPORTED' })
  assert.ok(!(await readdir(cwd)).includes('drift'))
})
