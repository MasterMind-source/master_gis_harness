import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { executeOperator, operatorTool } from '../../plugin-activation/src/operator.ts'
import { apply, Config } from '../src/index.ts'

test('workbench dispatch preserves domain selectors, snapshot pins and artifact paths', async () => {
  const cwd = tmpdir()
  const signal = new AbortController().signal
  const selected = new Error('Store received the routed request')
  let request
  const config = {
    timeoutMs: 1000,
    store: {
      allowsWorkspaceRoot: path => path === cwd,
      allowsWorkspacePath: path => path === join(cwd, 'runs/decode/slice.tif'),
      operator: args => { request = args; throw selected },
    },
  }
  const bus = operatorTool((args, root, signal) => executeOperator(config, args, root, signal))
  assert.equal(bus.name, 'gis_extension_run_operator')
  const exec = { agent: { session: { header: { cwd } } }, signal }
  const inputs = { slice: 'runs/decode/slice.tif' }
  const snapshot_id = 'a'.repeat(64)
  for (const selector of [
    ...['rs.spectral', 'rs.time_series', 'rs.change', 'rs.quality', 'time_cube'].map(capability_tag => ({ capability_tag })),
    { extension_id: 'approved-operator' },
  ]) {
    const args = { ...selector, snapshot_id, inputs, params: { band: 1 } }
    await assert.rejects(bus.execute(args, exec), error => error === selected)
    assert.deepEqual(request, args)
  }
  await assert.rejects(bus.execute({ capability_tag: 'time_cube', extension_id: 'approved-operator', inputs }, exec),
    { code: 'INVALID_EXTENSION_REQUEST' })
})

test('cube aggregation binds decoded inputs to registered times and masks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gis-cube-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'runs', 'decode'), { recursive: true })
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal, osr
gdal.UseExceptions()
osr.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(4326)
for name, kind, value in [('data', gdal.GDT_Float32, 280), ('qa', gdal.GDT_Byte, 1)]:
    with gdal.GetDriverByName('GTiff').Create(f'runs/decode/{name}.tif', 2, 1, 1, kind) as raster:
        raster.SetGeoTransform((0, 1, 0, 1, 0, -1))
        raster.SetSpatialRef(srs)
        band = raster.GetRasterBand(1)
        band.Fill(value)
        if name == 'data':
            band.SetUnitType('K')
`], { cwd: root })
  const artifact = name => {
    const path = 'runs/decode/' + name + '.tif'
    return { path, sha256: createHash('sha256').update(readFileSync(join(root, path))).digest('hex') }
  }
  const data = artifact('data')
  const qa = artifact('qa')
  const acquiredAt = '2024-01-01T00:00:00Z'
  const session = { id: 'session', header: { cwd: root } }
  const exec = { agent: { id: session.id, session }, callId: 'cube', signal: AbortSignal.timeout(60_000) }
  const policy = { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) }
  let tool
  const disposers = []
  await apply({
    sessions: { get: () => session },
    sandboxPolicy: policy,
    get: key => key === 'sandboxPolicy' ? policy : undefined,
    tools: { register: registration => { tool = registration; return () => {} } },
    effect: mount => disposers.push(mount()),
  }, Config({
    workspaceRoot: root,
    backendRoot: process.env.DSH_GIS_CUBE_BACKEND_DIR ?? join(tmpdir(), 'gis-cube-deps'),
    assets: [{ id: 'data', path: data.path, qaId: 'qa', band: 1, acquiredAt, variable: 'temperature',
      unit: 'K', measurementKind: 'intensive' }],
    masks: [{ id: 'qa', path: qa.path, rule: 'include value 1' }],
    memoryTierGiB: 2, stagingBytes: 64 * 2 ** 20,
  }))
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  assert.match(tool.description, /call gis_extension_run_operator with capability_tag "time_cube"/u)
  assert.match(tool.description, /extension_id[^.]+\. Forward snapshot_id[^,]+, map artifact paths to inputs by alias/u)
  const observation = { asset_ref: 'data', qa_ref: 'qa', acquired_at: acquiredAt, band: 1 }
  const request = { schema_version: '1', observations: [observation], operation: 'mean', measurement_kind: 'intensive',
    unit: 'K', min_valid: 1, window: { start: acquiredAt, end: '2024-01-02T00:00:00Z', step_seconds: 86400 } }
  const decoded = { ...observation, asset_ref: { ...data, artifact_kind: 'geotiff', format: 'netcdf',
    metadata: { time_slice: acquiredAt } }, qa_ref: { ...qa, artifact_kind: 'geotiff' } }
  const run = (input, output_dir) => tool.execute({ ...request, observations: [input], output_dir }, exec)
  await assert.rejects(run({ ...decoded, qa_ref: { ...decoded.qa_ref, artifact_kind: 'geoparquet' } }, 'refused'),
    /INVALID_ARTIFACT_KIND/)
  await assert.rejects(run({ ...decoded, asset_ref: { ...decoded.asset_ref, sha256: 'f'.repeat(64) } }, 'refused'),
    /INPUT_CHANGED/)
  assert.deepEqual(readdirSync(join(root, 'runs')), ['decode'])
  const baseline = await run(observation, 'baseline')
  const adopted = await run(decoded, 'adopted')
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, adopted), [])
  assert.deepEqual(adopted.summary, baseline.summary)
  assert.equal(adopted.summary.n_valid, 2)
  assert.deepEqual(adopted.decodedSources, [decoded.asset_ref, decoded.qa_ref])
  assert.deepEqual(JSON.parse(readFileSync(join(root, adopted.manifest), 'utf8')).decodedSources, adopted.decodedSources)
})
