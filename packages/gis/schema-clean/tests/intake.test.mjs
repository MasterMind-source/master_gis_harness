/** Spatial validation requires a source CRS even when an expected CRS is supplied. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { SchemaCleanEngine } from '../src/engine.ts'
import { validationParameters, cleaningParameters } from '../src/schema.ts'

test('spatial intake distinguishes source requirements from output and validation options', () => {
  assert.match(validationParameters.input.description, /geometry and source CRS.*Attribute-only tables are unsupported/u)
  assert.match(validationParameters.schema.properties.crs.description, /validation only/u)
  assert.match(cleaningParameters.output.description, /Fresh.*Preserve the input/u)
})

test('confirmed CSV join preserves geometry and both originals, refusing ambiguous repairs and escaped paths', async t => {
  const root = mkdtempSync(join(tmpdir(), 'join-'))
  const engine = new SchemaCleanEngine({ workspaceRoot: root, python: '/usr/bin/python3', timeoutMs: 30000,
    maxFileBytes: 1048576, maxOutputBytes: 1048576, maxFeatures: 10, maxFields: 8 })
  t.after(async () => { await engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const exec = { workspaceRoot: root, sessionId: 'session', callId: 'join', signal: AbortSignal.timeout(60000) }
  mkdirSync(join(root, 'data'))
  const input = 'data/sites.geojson'
  const table = 'data/readings.csv'
  const sites = JSON.stringify({ type: 'FeatureCollection', name: 'sites',
    features: [' ST-01 ', 'st-02'].map((Station, i) => ({ type: 'Feature',
      properties: { Station, Label: i ? ' South ' : ' North ' },
      geometry: { type: 'Point', coordinates: [-74 + i, 41] } })) })
  const csv = 'SiteCode,Reading\n,23\n" st-01 ",17\n'
  writeFileSync(join(root, input), sites)
  writeFileSync(join(root, table), csv)
  const spatial = { input, layer: 'sites' }
  const report = await engine.schemaValidate({ ...spatial, table, schema: { crs: 'EPSG:4326', geometryType: 'Point' } }, exec)
  assert.equal(report.validationStatus, 'passed')
  assert.deepEqual(report.csvReport, { rows: 2, blankCounts: { SiteCode: 1, Reading: 0 } })
  const keys = { input: table, leftKey: 'Station', rightKey: 'SiteCode', normalize: 'trim_upper' }
  const repair = { field: 'Reading', equals: '23', key: 'ST-02' }
  const args = { ...spatial, output: 'merged.gpkg', join: { ...keys, repair }, fieldMap: [
    { source: 'Station', target: 'station_id', type: 'string', nullable: false },
    { source: 'Label', target: 'station_name', type: 'string', nullable: false },
    { source: 'csv.Reading', target: 'reading', type: 'real', nullable: false },
  ], valueRules: [{ field: 'station_name', operation: 'trim', trim: true }], onInvalid: 'fail' }
  symlinkSync(join(root, table), join(root, 'alias.csv'))
  for (const file of ['alias.csv', 'data/../readings.csv', join(root, table)]) {
    await assert.rejects(engine.attributesClean({ ...args, join: { ...args.join, input: file } }, exec), { code: 'PATH' })
  }
  for (const change of [keys, { ...keys, repair: { ...repair, equals: '17' } },
    { ...keys, repair: { ...repair, key: 'st-01' } }, { ...keys, repair: { ...repair, key: 'ST-03' } }]) {
    await assert.rejects(engine.attributesClean({ ...args, join: change }, exec), { code: 'SCHEMA_MISMATCH' })
  }
  assert.ok(!readdirSync(root).includes(args.output))
  const result = await engine.attributesClean(args, exec)
  assert.deepEqual(result.table, report.table)
  assert.equal(result.input.sha256, report.source.sha256)
  assert.equal(result.output.featureCount, 2)
  assert.equal(result.qc.geometryPreserved, true)
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
from osgeo import ogr
ogr.UseExceptions()
with ogr.Open('merged.gpkg') as ds:
    assert [(f['station_id'], f['station_name'], f['reading'], f.geometry().GetX()) for f in ds.GetLayerByName('cleaned')] == [
        ('ST-01', 'North', 17., -74.), ('ST-02', 'South', 23., -73.)]
`], { cwd: root })
  await assert.rejects(engine.attributesClean(args, exec), { code: 'OUTPUT_EXISTS' })
  assert.equal(readFileSync(join(root, input), 'utf8'), sites)
  assert.equal(readFileSync(join(root, table), 'utf8'), csv)
})
