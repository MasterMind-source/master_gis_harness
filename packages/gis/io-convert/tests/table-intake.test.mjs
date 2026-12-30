/** Table intake uses the single-output composite and no legacy vector fields. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { apply } from '../src/index.ts'

test('CSV schema specifies confirmed WGS84 columns and rejects mixed batch fields', async t => {
  const tools = new Map()
  apply({ effect: mount => t.after(mount()), tools: { register(tool) { tools.set(tool.name, tool); return () => {} } } }, {
    python: '/usr/bin/python3', workspaceRoot: '/workspace', runtimeManifest: '/runtime/manifest.json',
    maxFileBytes: 1024, maxBatchBytes: 2048, maxFeatures: 10, maxCells: 100, maxOutputBytes: 2048, timeoutMs: 1000,
  })
  const tool = tools.get('gis_io_convert.batch')
  assert.deepEqual(JSON.parse(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
    JSON.parse(readFileSync(new URL('./model-schema.json', import.meta.url))))
  assert.match(tool.description, /UTF-8 CSV.*EPSG:4326.*longitude, latitude.*Omit layer/u)
  const composite = { inputs: ['data/field-survey.csv'], output: 'runs/new.gpkg', options: { longitude: 'x', latitude: 'y' } }
  await assert.rejects(tool.execute({ composite, layer: 'survey' }, {}),
    { code: 'INVALID_REQUEST', message: /only composite.inputs.*EPSG:4326/u })
})

test('sandbox CSV import uses the measured runtime and fails closed on component drift', async t => {
  const root = mkdtempSync(join(tmpdir(), 'table-intake-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'data'))
  const python = '/usr/bin/python3'
  const runtimeManifest = join(root, 'runtime.json')
  execFileSync(python, ['-IB', join(import.meta.dirname, '../src/runtime.py'), '--output', runtimeManifest])
  const tools = new Map()
  const session = { id: 'session', header: { cwd: root } }
  const policy = { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) }
  apply({ effect: mount => t.after(mount()), get: key => key === 'sandboxPolicy' ? policy : undefined,
    tools: { register(tool) { tools.set(tool.name, tool); return () => {} } } }, {
    python, workspaceRoot: root, runtimeManifest, maxFileBytes: 65536, maxBatchBytes: 8388608,
    maxFeatures: 10, maxCells: 100, maxOutputBytes: 1048576, timeoutMs: 30000,
  })
  const path = 'data/survey.csv'
  const csv = 'district,area,longitude,latitude\n 海棠区 ,NA,-74,41\n北区,,120,30\n'
  writeFileSync(join(root, path), csv)
  const run = output => tools.get('gis_io_convert.batch').execute({ composite: {
    inputs: [path], output, options: { longitude: 'longitude', latitude: 'latitude' },
  } }, { agent: { id: session.id, session }, callId: 'csv', signal: AbortSignal.timeout(30000) })
  const result = await run('survey.gpkg')
  assert.equal(result.readback.featureCount, 2)
  assert.equal(result.readback.crsEpsg, 4326)
  execFileSync(python, ['-IB', '-c', `
from osgeo import ogr
ogr.UseExceptions()
with ogr.Open("survey.gpkg") as ds:
    assert [(f["district"], f["area"], f.geometry().GetX()) for f in ds.GetLayerByName("clean")] == [
        ("海棠区", "NA", -74), ("北区", "", 120)]
`], { cwd: root })
  const manifest = JSON.parse(readFileSync(runtimeManifest))
  manifest.files[0].sha256 = '0'.repeat(64)
  writeFileSync(runtimeManifest, JSON.stringify(manifest))
  await assert.rejects(run('drift.gpkg'), { code: 'PROCESS_FAILED' })
  assert.equal(readFileSync(join(root, path), 'utf8'), csv)
})
