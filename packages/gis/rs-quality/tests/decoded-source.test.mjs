import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/index.ts'

test('quality masking accepts decoded numeric and QA rasters with verified evidence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-quality-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'data'))
  mkdirSync(join(root, 'runs'))
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal, osr
gdal.UseExceptions()
osr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(3857)
for name, kind, value in [('numeric', gdal.GDT_Float32, .5), ('qa', gdal.GDT_Byte, 1)]:
    with gdal.GetDriverByName('GTiff').Create(f'data/{name}.tif', 2, 1, 1, kind) as raster:
        raster.SetGeoTransform((0, 1, 0, 1, 0, -1))
        raster.SetSpatialRef(srs)
        raster.GetRasterBand(1).Fill(value)
`], { cwd: root })
  const artifact = (name, format) => {
    const path = 'data/' + name + '.tif'
    const sha256 = createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
    return { path, sha256, artifact_kind: 'geotiff', format }
  }
  const input = artifact('numeric', 'netcdf')
  const qaMask = { ...artifact('qa', 'custom'), metadata: { qa_rule: 'include value 1' } }
  const asset = ({ path, sha256 }) => ({ path, sha256, source: 'fixture', license: 'MIT' })
  const session = { id: 'session', header: { cwd: root } }
  const exec = { agent: { id: session.id, session }, callId: 'quality', signal: AbortSignal.timeout(60_000) }
  const policy = { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) }
  let tool
  const disposers = []
  await apply({
    sessions: { get: () => session },
    sandboxPolicy: policy,
    get: key => key === 'sandboxPolicy' ? policy : undefined,
    tools: { register: registration => { tool = registration; return () => {} } },
    effect: mount => disposers.push(mount()),
  }, { workspaceRoot: root, assets: [asset(input), { ...asset(qaMask), qaSource: 'fixture QA' }] })
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  assert.match(tool.description, /call gis_extension_run_operator with capability_tag "rs\.quality"/u)
  assert.match(tool.description, /extension_id[^.]+\. Forward snapshot_id[^,]+, map artifact paths to inputs by alias/u)
  const { qaSource, qaEncoding } = tool.parameters.properties
  assert.ok(qaSource.description.includes(JSON.stringify({ qaMask: qaMask.path, qaSource: 'fixture QA' })))
  assert.equal(qaEncoding.const, '1_INCLUDE_0_EXCLUDE_255_UNKNOWN')
  const params = { input, qaMask, qaSource: 'fixture QA', qaEncoding: '1_INCLUDE_0_EXCLUDE_255_UNKNOWN', bands: [1] }
  await assert.rejects(tool.execute({ ...params, qaMask: { ...qaMask, artifact_kind: 'geoparquet' },
    output: 'runs/refused' }, exec), /INVALID_ARTIFACT_KIND/)
  await assert.rejects(tool.execute({ ...params, qaMask: { ...qaMask, sha256: 'f'.repeat(64) },
    output: 'runs/refused' }, exec), /INPUT_CHANGED/)
  assert.deepEqual(readdirSync(join(root, 'runs')), [])
  await assert.rejects(tool.execute({ ...params, input: 'data/../numeric.tif', output: 'runs/refused' }, exec), /INVALID_REQUEST/)
  await assert.rejects(tool.execute({ ...params, input: 'data/copy.tif', output: 'runs/refused' }, exec), /PATH_DENIED.*registered/)
  await assert.rejects(tool.execute({ ...params, qaSource: 'other', output: 'runs/refused' }, exec), /QA_ENCODING_REQUIRED/)
  const baseline = await tool.execute({ ...params, input: input.path, qaMask: qaMask.path, output: 'runs/baseline' }, exec)
  const result = await tool.execute({ ...params, output: 'runs/decoded' }, exec)
  assert.deepEqual(result.qualityCounts, baseline.qualityCounts)
  assert.deepEqual(result.decodedSources, [input, qaMask])
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, result), [])
  const receipt = JSON.parse(readFileSync(join(root, result.receiptRef), 'utf8'))
  assert.deepEqual(receipt.decodedSources, result.decodedSources)
})
