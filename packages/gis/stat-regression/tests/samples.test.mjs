/** Native executor checks for the GDAL-enabled deployment of the packed plugin. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import Policy from '@deepseek-ai/dsh-sandbox-policy'

const id = 'gis-stat-regression'
const name = '@deepseek-ai/dsh-gis-stat-regression'
const names = ['fit', 'prepare_from_samples', 'validate'].map(s => 'spatial.regression.' + s)
const [fit, prepare, validate] = names
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
const output = process.env.GIS_REGRESSION_EVIDENCE
const save = (path, data) => { if (output) write(join(output, path), data) }
const runtimeRoot = process.env.GIS_REGRESSION_RUNTIME

async function start(t) {
  const root = mkdtempSync(join(tmpdir(), 'samples-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  for (const plugin of [Sessions, Projections, SystemPrompt, Tools, Native, LocalSubprocessRuntime]) await ctx.plugin(plugin)
  await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: root })
  await ctx.plugin(Loader, { baseUrl: import.meta.url })
  const path = ref => join(root, ref)
  const ref = file => ({ ref: file, sha256: sha(readFileSync(path(file))) })
  for (const dir of ['assets', 'runs']) mkdirSync(path(dir))
  const config = { workspaceRoot: root, runtimeRoot, timeoutMs: 15000 }
  const load = async (deployment = config) => {
    await ctx.loader.root.update([{ id, name, config: deployment }])
    await ctx.loader.await()
    await ctx.loader.resolve(id).fiber.await()
  }
  const unload = async () => {
    await ctx.loader.update(id, { disabled: true })
    await ctx.loader.root.update([])
    await ctx.loader.await()
    assert.deepEqual(ctx.tools.schemas(), [])
  }
  const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
  const agent = { id: session.id, session, ctx }
  const calls = []
  async function call(tool, args, error) {
    const result = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(20000), calls: [
      { type: 'tool-call', id: 'samples-' + calls.length, name: tool, arguments: JSON.stringify(args) },
    ] })
    const reply = result.results[0].result
    calls.push({ tool, args, reply })
    assert.equal(reply.isError, Boolean(error), JSON.stringify(reply))
    if (error) {
      assert.match(JSON.stringify(reply.content), error)
      assert.equal(reply.value, undefined)
      return
    }
    assert(JSON.stringify(reply.content).length < 2048)
    const value = reply.value
    if (value.receipt_sha256) assert.equal(value.receipt_sha256, ref(value.receipt_ref).sha256)
    return value
  }
  return { ctx, root, ref, path, config, load, unload, calls, call }
}

test('Loader rolls back a conflict at validation and reloads the three model-visible schemas', async t => {
  const { ctx, config, load, unload } = await start(t)
  const remove = ctx.tools.register({
    name: validate, description: 'Occupied', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'reserved',
  })
  await assert.rejects(load(), /regression.validate/)
  assert.deepEqual(ctx.tools.schemas().map(s => s.name), [validate])
  remove()
  await unload()
  for (const timeoutMs of [499, 15001]) {
    await assert.rejects(load({ ...config, timeoutMs }))
    await unload()
  }
  rmSync(join(config.workspaceRoot, 'assets'), { recursive: true })
  await assert.rejects(load(), /PATH_DENIED/)
  await unload()
  mkdirSync(join(config.workspaceRoot, 'assets'))
  for (let i = 0; i < 2; i++) {
    await load()
    const schemas = ctx.tools.schemas()
    assert.deepEqual(schemas.map(s => s.name), names)
    save('schemas.json', schemas)
    assert.deepEqual(schemas, json(new URL('./model-schema.snapshot.json', import.meta.url)))
    await unload()
  }
  save('loader.json', { entry: import.meta.resolve(name), config, rollback: true, rejectedTimeouts: [499, 15001],
    names, loads: 2, afterUnload: ctx.tools.schemas(), network: Object.keys(networkInterfaces()) })
})

function fixture(role) {
  const train = role === 'training'
  const row = train ? 0 : 1
  const ratios = train ? [2, 3, 4, 5, 6] : [3, 4, 5, 2]
  const records = ratios.map((v, col) => ({
    dataset_role: role, original_id: String(10 - col), source_row: 2 + col, duplicate_id: false,
    measured_value: (train ? [1, 3, 2, 4, 5] : [2, 3, 5, 1])[col], measured_unit: 'mg/L',
    x: 10.5 + col, y: 40.5 - row, row, col,
    bands: [{ band: 4, status: 'OK', value: v }, { band: 3, status: 'OK', value: 2 }],
  }))
  return {
    schema: 'raster-samples/1', success: true, summary: { rows: records.length },
    parameters: { datasetRole: role, measuredUnit: 'mg/L', columns: { measured: 'Chl-a' } },
    source: { path: 'image.tif', sha256: sha('image') }, table: { path: role + '.csv', sha256: sha(role) },
    raster_crs_wkt: 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]',
    transform: [10, 1, 0, 41, 0, -1], records,
  }
}

test('adapter rejects wrong roles, duplicate IDs, unusable measurements and undefined ratios', async t => {
  const { load, path, ref, call, calls } = await start(t)
  await load()
  for (const mutate of [
    table => { table.parameters.datasetRole = 'validation' },
    table => { table.records[1].original_id = table.records[0].original_id },
    table => { table.records[1].measured_unit = 'g/L' },
    table => { table.records[0].measured_value = null },
    table => { table.records[1].bands[0].status = 'NODATA' },
    table => { table.records[0].bands[1].value = 0 },
  ]) {
    const table = fixture('training')
    mutate(table)
    write(path('assets/test.json'), table)
    await call(prepare, { samples: ref('assets/test.json'), output_name: 'reject' }, /INVALID_SCHEMA|MISSING_OR_INVALID_VALUE/)
  }
  assert.deepEqual(readdirSync(path('assets')), ['test.json'])
  save('rejections.json', calls)
})

test('fit and validate shuffled samples against the written GeoTIFF, including a rehashed pixel edit', async t => {
  const { root, ref, path, load, unload, calls, call } = await start(t)
  await load()
  const real = process.env.GIS_REGRESSION_SAMPLES
  for (const role of ['training', 'validation']) {
    const filename = role + '.json'
    if (real) copyFileSync(join(real, filename), path('assets/' + filename))
    else write(path('assets/' + filename), fixture(role))
  }
  const training = json(path('assets/training.json'))
  const validation = json(path('assets/validation.json'))
  const args = { samples: ref('assets/training.json'), output_name: 'prepared' }
  const inputs = await call(prepare, args)
  await call(prepare, args, /OUTPUT_CONFLICT/)
  assert.equal(inputs.n, real ? 38 : 5)
  for (const file of [inputs.data, inputs.encoding, inputs.assumptions.evidence]) assert.deepEqual(file, ref(file.ref))
  const data = json(path(inputs.data.ref))
  const encoding = json(path(inputs.encoding.ref))
  assert.deepEqual(data.encoding_receipt, inputs.encoding)
  assert.deepEqual(data.ids, training.records.map(r => 'training:' + r.original_id))
  assert.deepEqual(data.y, training.records.map(r => r.measured_value))
  assert.deepEqual(encoding.sources.map(s => s.sha256), [args.samples.sha256, training.source.sha256, training.table.sha256])
  const { evidence, ...declaration } = inputs.assumptions
  assert.deepEqual(Object.values(declaration), Array(4).fill('unknown'))
  assert.deepEqual(json(path(evidence.ref)).declaration, declaration)
  const fitted = await call(fit, { model: 'ols_hc3', data: inputs.data, assumptions: inputs.assumptions,
    alpha: 0.05, multiple_testing: 'holm_all_parameters', output_name: 'model' })
  assert.equal(fitted.inference_eligible, false)
  assert.equal(json(path(fitted.fit_ref)).out_of_sample_validation, 'NOT_RUN')
  if (real) assert(Math.abs(fitted.ols_r2 - 0.7822) < 0.00005, String(fitted.ols_r2))
  const raster = 'assets/prediction.tif'
  const files = real ? [process.env.GIS_REGRESSION_SCENE, process.env.GIS_REGRESSION_MASK] : []
  const generation = execFileSync('/usr/bin/python3', ['-B', fileURLToPath(new URL('./prediction.py', import.meta.url)), root, ...files])
  if (real) save('scene.json', JSON.parse(generation))
  const validateArgs = { manifest: ref(fitted.receipt_ref), samples: ref('assets/validation.json'),
    prediction: ref(raster), output_name: 'score' }
  const result = await call(validate, validateArgs)
  assert.equal(result.n, real ? 20 : 4)
  assert.equal(result.unit, 'mg/L')
  const { ref: pathRef, sha256 } = ref(raster)
  const decoded = { value: { artifact_kind: 'geotiff', nodata: null }, format: 'cog', files: [{ path: pathRef, sha256 }] }
  const pinned = await call(validate, { ...validateArgs, prediction: decoded, output_name: 'decoded' })
  assert.deepEqual(pinned.decodedSources, [{ path: pathRef, sha256, artifact_kind: 'geotiff', format: 'cog', metadata: decoded.value }])
  assert.deepEqual(json(path(pinned.receipt_ref)).decodedSources, pinned.decodedSources)
  await call(validate, { ...validateArgs, output_name: 'wrong', prediction: {
    path: pathRef, sha256, artifact_kind: 'parquet',
  } }, /INVALID_ARTIFACT_KIND/)
  await call(validate, { ...validateArgs, output_name: 'drifted', prediction: {
    path: pathRef, sha256: '0'.repeat(64), artifact_kind: 'geotiff',
  } }, /FILE_HASH_CHANGED/)
  const table = readFileSync(path(result.residuals.ref))
  assert.equal(result.residuals.sha256, sha(table))
  assert.equal(result.residuals.bytes, table.length)
  const { records } = JSON.parse(table)
  assert.deepEqual(records.map(r => r.original_id), validation.records.map(r => r.original_id))
  for (const [index, point] of records.entries()) {
    assert.equal(point.predicted, Math.fround(point.equation))
    assert.equal(point.measured, validation.records[index].measured_value)
    assert.equal(point.residual, point.measured - point.predicted)
  }
  if (real) {
    assert(result.R2_corr >= 0.90 && result.R2_1to1 >= 0.89 && result.RMSE <= 0.0036 && result.MAE <= 0.0028)
    if (output) {
      for (const folder of ['assets/prepared', 'runs/model', 'runs/score']) {
        const target = join(output, folder)
        mkdirSync(target, { recursive: true })
        for (const file of readdirSync(path(folder))) copyFileSync(path(join(folder, file)), join(target, file))
      }
      copyFileSync(path(raster), join(output, raster))
    }
  }
  await call(validate, validateArgs, /OUTPUT_CONFLICT/)
  const bad = { ...validateArgs, output_name: 'reject' }
  await call(validate, { ...bad, manifest: args.samples }, /PATH_DENIED/)
  await call(validate, { ...bad, samples: args.samples }, /INVALID_SCHEMA/)
  if (!real) {
    const original = json(path(fitted.receipt_ref))
    const fitDoc = json(path(fitted.fit_ref))
    original.inputs.data.sha256 = sha('unrelated observations')
    fitDoc.inputs = original.inputs
    write(path(fitted.fit_ref), fitDoc)
    original.outputs['fit.json'].sha256 = ref(fitted.fit_ref).sha256
    write(path(fitted.receipt_ref), original)
    await call(validate, { ...bad, manifest: ref(fitted.receipt_ref) }, /MODEL_MISMATCH/)
    original.inputs.data.sha256 = inputs.data.sha256
    write(path(fitted.fit_ref), fitDoc)
    original.outputs['fit.json'].sha256 = ref(fitted.fit_ref).sha256
    write(path(fitted.receipt_ref), original)
    assert.deepEqual(ref(fitted.receipt_ref), bad.manifest)
    const originalRaster = readFileSync(path(raster))
    for (const [edit, code] of [
      ['dst.SetGeoTransform([10.1, 1, 0, 41, 0, -1])', /GRID_MISMATCH/],
      ['dst.GetRasterBand(1).Fill(-9999)', /RASTER_INVALID/],
    ]) {
      execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal
import sys
gdal.UseExceptions()
with gdal.Open(sys.argv[1], gdal.GA_Update) as dst:
    ${edit}
`, path(raster)])
      await call(validate, { ...bad, prediction: ref(raster) }, code)
      writeFileSync(path(raster), originalRaster)
    }
  }
  const first = records[0]
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal
import struct, sys
gdal.UseExceptions()
with gdal.Open(sys.argv[1], gdal.GA_Update) as dst:
    dst.GetRasterBand(1).WriteRaster(${first.col}, ${first.row}, 1, 1, struct.pack('f', ${first.predicted} + 0.001))
`, path(raster)])
  await call(validate, bad, /FILE_HASH_CHANGED/)
  await call(validate, { ...bad, prediction: ref(raster) }, /PREDICTION_MISMATCH/)
  write(path('runs/model/coefficients.json'), {})
  await call(validate, bad, /FILE_HASH_CHANGED/)
  assert(!existsSync(path('runs/reject')))
  assert.deepEqual(readdirSync(path('runs')).sort(), ['decoded', 'model', 'score'])
  await unload()
  assert(!readdirSync(tmpdir()).some(n => n.startsWith('gis-stat-regression-')))
  save('calls.json', calls)
  save('metrics.json', { training: fitted, validation: result })
})
