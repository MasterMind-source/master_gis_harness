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
  assert.equal(result.qc.matchRateMatches, true)
  assert.deepEqual(result.matchRate, { totalFeatures: 2, matchedFeatures: 2, validObservations: 2,
    unmatchedFeatures: 0, matchedNullFeatures: 0, noDataFeatures: 0, extraTableRows: 0 })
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

function intake(t, maxFeatures = 177) {
  const root = mkdtempSync(join(tmpdir(), 'intake-'))
  const engine = new SchemaCleanEngine({ workspaceRoot: root, python: '/usr/bin/python3', timeoutMs: 30000,
    maxFileBytes: 2097152, maxOutputBytes: 2097152, maxFeatures, maxFields: 64 })
  t.after(async () => { await engine.dispose(); rmSync(root, { recursive: true, force: true }) })
  const exec = { workspaceRoot: root, sessionId: 'session', callId: 'intake', signal: AbortSignal.timeout(120000) }
  return { root, engine, exec }
}

function polygon(x) {
  return [[[x, 0], [x + 0.25, 0], [x + 0.25, 1], [x, 1], [x, 0]]]
}

function countries(code = i => 'C' + i) {
  const features = Array.from({ length: 177 }, (_, i) => {
    const x = i - 90
    const properties = Object.fromEntries(Array.from({ length: 166 }, (_, j) => ['attr' + j, i * 1000 + j]))
    return { type: 'Feature', properties: { ...properties, ISO_A3: code(i), ADMIN: 'Country ' + i },
      geometry: i < 148 ? { type: 'Polygon', coordinates: polygon(x) }
        : { type: 'MultiPolygon', coordinates: [polygon(x), polygon(x + 0.5)] } }
  })
  return JSON.stringify({ type: 'FeatureCollection', name: 'ne_110m_admin_0_countries', features })
}

test('168-column GeoJSON resolves its internal layer and preserves all 177 geometries and projected values', async t => {
  const { root, engine, exec } = intake(t)
  const input = 'countries.geojson'
  const name = 'ne_110m_admin_0_countries'
  writeFileSync(join(root, input), countries())
  const keepFields = ['ADMIN', 'attr82', 'ISO_A3']
  const schema = { geometryType: 'MultiPolygon', crs: 'EPSG:4326',
    requiredFields: [{ name: 'ISO_A3', type: 'string', nullable: false }],
    valueRules: [{ field: 'attr82', kind: 'range', min: 82, max: 176082 }] }
  await assert.rejects(engine.schemaValidate({ input, schema }, exec), { code: 'RESOURCE_LIMIT' })
  const report = await engine.schemaValidate({ input, keepFields, schema }, exec)
  assert.equal(report.source.layer, name)
  assert.equal(report.validationStatus, 'passed')
  assert.equal(report.schemaReport.geometryType, 'MultiPolygon')
  assert.equal(report.schemaReport.checkedFeatures, 177)
  assert.equal(report.schemaReport.ruleCounts[0].passed, 177)
  assert.deepEqual(report.schemaReport.fields.map(f => f.name), keepFields)
  const args = { input, layer: 'countries', keepFields, output: 'world.gpkg', fieldMap: [
    { source: 'ISO_A3', target: 'code', type: 'string', nullable: false },
    { source: 'ADMIN', target: 'country', type: 'string', nullable: false },
    { source: 'attr82', target: 'amount', type: 'integer', nullable: false },
  ], valueRules: [], onInvalid: 'fail' }
  const result = await engine.attributesClean(args, exec)
  assert.deepEqual(result.input, report.source)
  assert.deepEqual(result.parameters, args)
  assert.equal(result.output.layer, 'cleaned')
  assert.equal(result.output.featureCount, 177)
  assert.equal(result.qc.readbackPassed, true)
  assert.equal(result.qc.geometryPreserved, true)
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
from osgeo import ogr
ogr.UseExceptions()
with ogr.Open('countries.geojson') as src, ogr.Open('world.gpkg') as dst:
    before, after = src.GetLayer(0), dst.GetLayerByName('cleaned')
    assert before.GetLayerDefn().GetFieldCount() == 168
    assert after.GetLayerDefn().GetFieldCount() == 3
    assert after.GetGeomType() == ogr.wkbMultiPolygon
    assert before.GetFeatureCount() == after.GetFeatureCount() == 177
    for i, (original, output) in enumerate(zip(before, after, strict=True)):
        assert output.items() == {'code': 'C' + str(i), 'country': 'Country ' + str(i), 'amount': i * 1000 + 82}
        g = original.geometry()
        assert g.GetGeometryType() == (ogr.wkbPolygon if i < 148 else ogr.wkbMultiPolygon)
        wkb = output.geometry().ExportToWkb()
        actual = ogr.CreateGeometryFromWkb(bytes(wkb))
        assert actual.GetGeometryType() == ogr.wkbMultiPolygon and actual.IsValid()
        assert actual.GetGeometryCount() == (1 if i < 148 else 2)
        assert (actual.GetGeometryRef(0) if i < 148 else actual).ExportToWkb() == g.ExportToWkb()
`], { cwd: root })
})

test('wide country polygons left-join aliased indicators and retain every no-data geometry', async t => {
  const { root, engine, exec } = intake(t, 194)
  const input = 'countries.geojson'
  const table = 'indicators.csv'
  const spatial = { input, layer: 'countries', keepFields: ['ADMIN', 'ISO_A3'] }
  const gdp = 'GDP per capita growth (annual %) — World Bank World Development Indicators'.slice(0, 72)
  const population = 'Population growth (annual %) — World Bank World Development Indicators, historical estimates'.slice(0, 80)
  assert.deepEqual([gdp.length, population.length], [72, 80])
  const columnAliases = { Code: 'iso_code', [gdp]: 'gdp_growth', [population]: 'pop_growth' }
  const geojson = countries(i => {
    if (i === 0) return ' c0 '
    if (i >= 145 && i <= 147) return '-99'
    if (i >= 164 && i <= 166) return [null, '', '   '][i - 164]
    return 'C' + i
  })
  writeFileSync(join(root, input), geojson)
  const header = `Code,Entity,"${gdp}","${population}"`
  const countryRows = Array.from({ length: 170 }, (_, i) => i)
    .filter(i => (i < 145 || i > 147) && (i < 164 || i > 166))
    .map(i => `C${i},Entity ${i},${i === 1 ? '' : i === 2 || i === 3 ? 'NA' : i / 4},${i === 4 || i === 5 ? 'NA' : i / 2}`)
  const extras = Array.from({ length: 30 }, (_, i) => `${i === 0 ? '' : i === 1 ? ' ' : 'REG' + i},Region ${i},1,2`)
  const csv = [header, ...countryRows, ...extras, ''].join('\n')
  writeFileSync(join(root, table), csv)

  const validation = { ...spatial, table, columnAliases, schema: { geometryType: 'MultiPolygon', crs: 'EPSG:4326' } }
  const inspected = await engine.schemaValidate(validation, exec)
  assert.equal(inspected.source.layer, 'ne_110m_admin_0_countries')
  assert.equal(inspected.validationStatus, 'passed')
  assert.deepEqual(inspected.csvReport, { rows: 194, blankCounts: { iso_code: 2, Entity: 0, gdp_growth: 1, pop_growth: 0 } })
  await assert.rejects(engine.schemaValidate({ ...validation, columnAliases: {} }, exec), { code: 'SCHEMA_INVALID' })
  for (const invalid of [null, { ['x'.repeat(513)]: 'alias' },
    Object.fromEntries(Array.from({ length: 129 }, (_, i) => ['header' + i, 'alias' + i]))]) {
    await assert.rejects(engine.schemaValidate({ ...validation, columnAliases: invalid }, exec), { code: 'SCHEMA_INVALID' })
  }
  await assert.rejects(engine.schemaValidate({ ...validation, columnAliases: { ...columnAliases, [gdp]: 'SQLITE_growth' } }, exec),
    { code: 'FIELD_CONFLICT', message: /reason=RESERVED/ })

  const fieldMap = [
    { source: 'ISO_A3', target: 'code', type: 'string', nullable: true },
    { source: 'ADMIN', target: 'country', type: 'string', nullable: false },
    { source: 'csv.iso_code', target: 'joined_code', type: 'string', nullable: true },
    { source: 'csv.Entity', target: 'entity', type: 'string', nullable: true },
    { source: 'csv.gdp_growth', target: 'gdp_growth', type: 'real', nullable: true },
    { source: 'csv.pop_growth', target: 'pop_growth', type: 'real', nullable: true },
  ]
  const args = { ...spatial, columnAliases, output: 'indicators.gpkg', onInvalid: 'fail',
    join: { input: table, leftKey: 'ISO_A3', rightKey: 'iso_code', normalize: 'trim_upper' },
    fieldMap, valueRules: [
      { field: 'entity', operation: 'replace_value', from: null, to: 'Unknown' },
      { field: 'gdp_growth', operation: 'map_null', nullTokens: ['', 'NA'] },
      { field: 'pop_growth', operation: 'map_null', nullTokens: ['', 'NA'] },
    ] }
  await assert.rejects(engine.attributesClean(args, exec), { code: 'SCHEMA_MISMATCH' })
  const left = { ...args, joinMode: 'left' }
  const collision = { ...columnAliases, [population]: 'GDP_GROWTH' }
  await assert.rejects(engine.schemaValidate({ ...validation, columnAliases: collision }, exec),
    { code: 'FIELD_CONFLICT', message: /CSV column names must be unique ignoring case/ })
  await assert.rejects(engine.attributesClean({ ...left, columnAliases: { ...columnAliases, [gdp]: 'entity' } }, exec),
    { code: 'FIELD_CONFLICT', message: /CSV column names must be unique ignoring case/ })
  const duplicate = 'duplicate.csv'
  writeFileSync(join(root, duplicate), [header, ...countryRows, ' c0 ,Duplicate,1,2', ''].join('\n'))
  await assert.rejects(engine.attributesClean({ ...left, join: { ...left.join, input: duplicate } }, exec),
    { code: 'SCHEMA_MISMATCH', message: /reason=DUPLICATE/ })
  await assert.rejects(engine.attributesClean({ ...left, fieldMap: fieldMap.map(m =>
    m.target === 'joined_code' ? { ...m, nullable: false } : m) }, exec),
    { code: 'SCHEMA_MISMATCH', message: /reason=RULE_VIOLATION/ })
  assert.ok(!readdirSync(root).includes(args.output))

  const result = await engine.attributesClean(left, exec)
  assert.deepEqual(result.parameters, left)
  assert.deepEqual(result.input, inspected.source)
  assert.deepEqual(result.table, inspected.table)
  assert.equal(result.output.featureCount, 177)
  assert.equal(result.qc.matchRateMatches, true)
  assert.equal(result.qc.geometryPreserved, true)
  assert.equal(result.report.nullified, 5)
  assert.equal(result.report.rules[0].unattempted, 13)
  assert.deepEqual(result.matchRate, { totalFeatures: 177, matchedFeatures: 164, validObservations: 159,
    unmatchedFeatures: 13, matchedNullFeatures: 5, noDataFeatures: 18, extraTableRows: 30 })
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
from osgeo import ogr
ogr.UseExceptions()
with ogr.Open('countries.geojson') as src, ogr.Open('indicators.gpkg') as dst:
    before, after = src.GetLayer(0), dst.GetLayerByName('cleaned')
    assert before.GetLayerDefn().GetFieldCount() == 168
    assert after.GetGeomType() == ogr.wkbMultiPolygon
    assert before.GetFeatureCount() == after.GetFeatureCount() == 177
    for i, (original, output) in enumerate(zip(before, after, strict=True)):
        matched = i < 170 and not 145 <= i <= 147 and not 164 <= i <= 166
        assert output['code'] == ('C' + str(i) if matched else original['ISO_A3'])
        assert output['country'] == original['ADMIN']
        assert output['joined_code'] == ('C' + str(i) if matched else None)
        assert output['entity'] == ('Entity ' + str(i) if matched else None)
        assert output['gdp_growth'] == (i / 4 if matched and i not in (1, 2, 3) else None)
        assert output['pop_growth'] == (i / 2 if matched and i not in (4, 5) else None)
        geom = original.geometry()
        assert geom.GetGeometryType() == (ogr.wkbPolygon if i < 148 else ogr.wkbMultiPolygon)
        expected = ogr.ForceToMultiPolygon(geom.Clone())
        assert output.geometry().ExportToWkb() == expected.ExportToWkb()
`], { cwd: root })
  assert.equal(readFileSync(join(root, input), 'utf8'), geojson)
  assert.equal(readFileSync(join(root, table), 'utf8'), csv)
})

test('left join shares a CSV match between repeated spatial keys and counts unused rows once', async t => {
  const { root, engine, exec } = intake(t)
  const input = 'sites.geojson'
  const table = 'readings.csv'
  writeFileSync(join(root, input), JSON.stringify({ type: 'FeatureCollection',
    features: [' a ', 'A'].map((key, i) => ({ type: 'Feature', properties: { key },
      geometry: { type: 'Point', coordinates: [i, 0] } })) }))
  writeFileSync(join(root, table), 'Code,Reading\nA,0\nB,1\n')
  const args = { input, output: 'sites.gpkg', onInvalid: 'fail', valueRules: [],
    join: { input: table, leftKey: 'key', rightKey: 'Code', normalize: 'trim_upper' },
    fieldMap: [{ source: 'csv.Reading', target: 'reading', type: 'integer', nullable: true }] }
  await assert.rejects(engine.attributesClean({ ...args, joinMode: 'strict' }, exec), { code: 'SCHEMA_MISMATCH' })
  const result = await engine.attributesClean({ ...args, joinMode: 'left' }, exec)
  assert.deepEqual(result.matchRate, { totalFeatures: 2, matchedFeatures: 2, validObservations: 2,
    unmatchedFeatures: 0, matchedNullFeatures: 0, noDataFeatures: 0, extraTableRows: 1 })
  assert.equal(result.report.fields.reading.nulls, 0)
  assert.equal(result.qc.matchRateMatches, true)
})

test('projection rejects invalid selections, hidden mapping sources and excessive raw width', async t => {
  const { root, engine, exec } = intake(t)
  for (const params of [validationParameters, cleaningParameters]) {
    assert.equal(params.layer.required, undefined)
    assert.equal(params.keepFields.type, 'array')
    assert.deepEqual(params.keepFields.items, { type: 'string' })
  }
  const input = 'wide.geojson'
  const write = width => writeFileSync(join(root, input), JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] },
      properties: Object.fromEntries(Array.from({ length: width }, (_, i) => ['f' + i, i])) },
  ] }))
  write(512)
  const validate = keepFields => engine.schemaValidate({ input, keepFields, schema: {} }, exec)
  for (const invalid of [null, 'f1', [], [''], [0], ['x'.repeat(64)], ['bad name'], ['sqlite_x'],
    Array.from({ length: 65 }, (_, i) => 'f' + i)]) {
    await assert.rejects(validate(invalid), { code: 'SCHEMA', message: /keepFields/ })
  }
  for (const duplicate of [['f1', 'f1'], ['f1', 'F1']]) {
    await assert.rejects(validate(duplicate), { code: 'FIELD_CONFLICT' })
  }
  await assert.rejects(validate(['f512']), { code: 'FIELD_MISSING', message: /keepFields/ })
  await assert.rejects(validate(['F1']), { code: 'FIELD_MISSING' })
  await assert.rejects(engine.schemaValidate({ input, layer: 'typo', schema: {}, keepFields: ['f1'] }, exec),
    { code: 'INVALID_LAYER' })
  const limit = await validate(Array.from({ length: 64 }, (_, i) => 'f' + (511 - i)))
  assert.equal(limit.source.layer, 'wide')
  assert.equal(limit.schemaReport.fields.length, 64)
  const args = { input, keepFields: ['f1'], output: 'hidden.gpkg', onInvalid: 'fail', valueRules: [],
    fieldMap: [{ source: 'f2', target: 'other', type: 'integer', nullable: false }] }
  await assert.rejects(engine.attributesClean(args, exec), { code: 'FIELD_MISSING' })
  await assert.rejects(engine.attributesClean({ ...args, onInvalid: 'quarantine' }, exec), { code: 'RESOURCE_LIMIT' })
  assert.ok(!readdirSync(root).includes(args.output))
  write(513)
  await assert.rejects(validate(['f1']), { code: 'RESOURCE_LIMIT' })
})

test('mixed geometry families fail validation and cleaning without publication', async t => {
  const { root, engine, exec } = intake(t)
  const input = 'mixed.geojson'
  for (const other of [{ type: 'Point', coordinates: [0, 0] }, { type: 'LineString', coordinates: [[0, 0], [1, 1]] }]) {
    writeFileSync(join(root, input), JSON.stringify({ type: 'FeatureCollection',
      features: [{ type: 'Polygon', coordinates: polygon(0) }, other].map(geometry =>
        ({ type: 'Feature', properties: { code: 'A' }, geometry })) }))
    const expected = { code: 'HETEROGENEOUS_GEOMETRY' }
    await assert.rejects(engine.schemaValidate({ input, schema: {} }, exec), expected)
    await assert.rejects(engine.attributesClean({ input, output: 'mixed.gpkg', onInvalid: 'fail', valueRules: [],
      fieldMap: [{ source: 'code', target: 'code', type: 'string', nullable: false }] }, exec), expected)
    assert.ok(!readdirSync(root).includes('mixed.gpkg'))
  }
})

test('GeoPackage requires an explicit layer and promotes late MultiPolygons in a declared Polygon layer', async t => {
  const { root, engine, exec } = intake(t)
  const input = 'regions.gpkg'
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
from osgeo import gdal, ogr, osr
ogr.UseExceptions()
gdal.PushErrorHandler('CPLQuietErrorHandler')
s = osr.SpatialReference()
s.ImportFromEPSG(4326)
with ogr.GetDriverByName('GPKG').CreateDataSource('regions.gpkg') as ds:
    generic = ds.CreateLayer('generic', s, ogr.wkbUnknown)
    layer = ds.CreateLayer('regions', s, ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn('label', ogr.OFTString))
    layer.CreateField(ogr.FieldDefn('amount', ogr.OFTString))
    for i, wkt in enumerate(['POLYGON ((0 0,1 0,1 1,0 0))', 'MULTIPOLYGON (((2 0,3 0,3 1,2 0)))']):
        f = ogr.Feature(layer.GetLayerDefn())
        f.SetField('label', 'record' + str(i))
        f.SetField('amount', '4' if i else 'bad')
        f.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        layer.CreateFeature(f)
        other = ogr.Feature(generic.GetLayerDefn())
        other.SetGeometry(f.geometry())
        generic.CreateFeature(other)
with ogr.Open('regions.gpkg') as ds:
    assert ds.GetLayerByName('regions').GetGeomType() == ogr.wkbPolygon
    assert ds.GetLayerByName('generic').GetGeomType() == ogr.wkbUnknown
`], { cwd: root })
  await assert.rejects(engine.schemaValidate({ input, schema: {} }, exec), { code: 'LAYER' })
  await assert.rejects(engine.schemaValidate({ input, layer: 'missing', schema: {} }, exec), { code: 'INVALID_LAYER' })
  const generic = await engine.schemaValidate({ input, layer: 'generic', schema: { geometryType: 'MultiPolygon' } }, exec)
  assert.equal(generic.validationStatus, 'passed')
  const spatial = { input, layer: 'regions', keepFields: ['amount'] }
  const report = await engine.schemaValidate({ ...spatial, schema: { geometryType: 'MultiPolygon' } }, exec)
  assert.equal(report.validationStatus, 'passed')
  const result = await engine.attributesClean({ ...spatial, output: 'subset.gpkg', onInvalid: 'quarantine',
    fieldMap: [{ source: 'amount', target: 'value', type: 'integer', nullable: false }], valueRules: [] }, exec)
  assert.equal(result.qc.quarantinedFeatures, 1)
  assert.equal(result.qc.cleanedFeatures, 1)
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
from osgeo import ogr
ogr.UseExceptions()
with ogr.Open('subset.gpkg') as ds:
    for name in ('quarantine', 'cleaned'):
        layer = ds.GetLayerByName(name)
        assert layer.GetGeomType() == ogr.wkbMultiPolygon
        f = layer.GetNextFeature()
        assert f.geometry().GetGeometryType() == ogr.wkbMultiPolygon
        assert f.items() == ({'label': 'record0', 'amount': 'bad'} if name == 'quarantine' else {'value': 4})
`], { cwd: root })
})
