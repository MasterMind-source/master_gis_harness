/** Run release-owned Landsat metadata checks in a native DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-products'
const tool = 'rs.inspect_landsat_product'
const sha = data => createHash('sha256').update(data).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixtures = read('fixture.json').datasets
const real = fixtures[0]
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed Landsat metadata with a native Session, exclusive receipt publication and in-flight cancellation', async t => {
  const sourceHashes = () => Object.fromEntries(fixtures.map(row => [row.path, sha(readFileSync(join(workspace, row.path)))]))
  const before = sourceHashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  symlinkSync(join(workspace, real.path), join(workspace, 'assets/linked.json'))
  const config = { workspaceRoot: workspace, datasets: [
    ...fixtures,
    { ...real, id: 'changed', sha256: '0'.repeat(64) },
    { ...real, id: 'linked', path: 'assets/linked.json' },
  ] }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'gis-rs-products', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_RS_REPORT, report)
  })
  ctx = await boot('gis-rs-products-native', profile, undefined, undefined, pathToFileURL(scope+'/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(definition => definition.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('rs-products-native-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (dataset_ref, output_name = 'unexpected') => ({ dataset_ref, output_name })
  let sequence = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const id = 'test-' + ++sequence
    const { results } = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', name: tool, arguments: JSON.stringify(args), id },
    ] })
    assert.equal(results.length, 1)
    return { result: results[0].result, id }
  }
  async function refuse(label, code, args, who, signal) {
    const { result } = await call(args, who, signal)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.content), new RegExp(code, 'i'))
    assert.equal(result.value, undefined)
    report.refusals.push({ label, code })
  }
  await refuse('unknown dataset', 'PATH_DENIED', request('unknown'))
  await refuse('wrong scope', 'PATH_DENIED', request(real.id), outside)
  await refuse('read-only scope', 'PATH_DENIED', request(real.id), readOnly)
  await refuse('arbitrary arguments', 'INVALID_REQUEST', {...request(real.id), url: 'https://example.invalid/path'})
  await refuse('output traversal', 'INVALID_REQUEST', request(real.id, '../escape'))
  await refuse('absent runs directory', 'PATH_DENIED', request(real.id))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked output directory', 'PATH_DENIED', request(real.id))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('changed input', 'INPUT_CHANGED', request('changed'))
  await refuse('linked input', 'PATH_DENIED', request('linked'))
  await refuse('missing sensor', 'INVALID_METADATA', request('missing-sensor'))
  await refuse('wrong calibration', 'INVALID_CALIBRATION', request('wrong-calibration'))
  await refuse('inconsistent grid', 'INVALID_GRID', request('wrong-grid'))
  await refuse('unsupported platform', 'UNSUPPORTED_PRODUCT', request('unsupported-platform'))
  await refuse('non-UTC time', 'INVALID_METADATA', request('wrong-timezone'))
  await refuse('duplicate decoded JSON key', 'INVALID_METADATA', request('duplicate-key'))
  await refuse('invalid UTF-8', 'INVALID_METADATA', request('bad-utf8'))
  await refuse('oversized input', 'LIMIT_EXCEEDED', request('over-budget'))

  const controller = new AbortController()
  let staged = false
  const waiter = watch(runs, (_kind, path) => {
    if (path?.startsWith('.rs-products-')) {
      staged = true
      controller.abort()
    }
  })
  try {
    await refuse('cancel after staging directory creation', 'CANCELLED|aborted', request(real.id, 'cancelled'), current, controller.signal)
  } finally {
    waiter.close()
  }
  assert(staged && controller.signal.aborted)
  assert.deepEqual(readdirSync(runs), [])
  report.checks.cancelledAfterStaging = true

  async function verify(dataset, output, expectation) {
    const { result, id } = await call(request(dataset.id, output))
    assert.equal(result.isError, false, JSON.stringify(result))
    const response = result.value
    assert.equal(response.status, 'SUCCEEDED')
    assert.equal(response.product_id, expectation.product)
    assert.equal(response.acquired_utc, expectation.time)
    assert.equal(response.surface_temperature, expectation.temperature)
    assert.equal(response.cloud_cover_percent, expectation.cloud)
    assert.deepEqual(response.grid, { epsg: expectation.epsg, width: expectation.width, height: expectation.height, pixel_size_m: 30 })
    assert.equal(response.scientific_validation, 'UNVERIFIED')
    assert.equal(response.raster_verification, 'UNVERIFIED')
    assert.equal(response.reflectance_bands.length, 7)
    assert.deepEqual(response.reflectance_bands[3], { band: 4, role: 'red', scale: 0.0000275, offset: -0.2 })
    const path = join(workspace, response.receipt_ref)
    const receipt = read(path)
    assert.equal(response.receipt_sha256, sha(readFileSync(path)))
    assert.equal(receipt.input.sha256, dataset.sha256)
    assert.equal(receipt.output.metadata_sha256, sha(Buffer.from(JSON.stringify(receipt.metadata, null, 2) + '\n')))
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.call_id, id)
    assert.equal(receipt.schema_id, 'gis-harness/landsat-product-metadata-receipt@1.0')
    assert.equal(receipt.metadata.quality.declared_files.length, 3)
    return { response, receipt }
  }
  const north = await verify(real, 'greenland', { product: 'LC08_L2SP_005009_20150710_20200908_02_T2',
    time: '2015-07-10T14:34:35.9783990Z', temperature: 'DECLARED_IN_METADATA', epsg: 32624, width: 8791, height: 8821, cloud: 54.65 })
  const polar = await verify(fixtures[1], 'antarctica', { product: 'LC08_L2SR_099120_20191129_20201016_02_T2',
    time: '2019-11-29T01:00:37.5764700Z', temperature: 'ABSENT_IN_PRODUCT', epsg: 3031, width: 9031, height: 9011, cloud: 100 })
  const synthetic = await verify(fixtures[2], 'control', { product: 'LC08_L2SP_005009_20240229_20240301_02_T2',
    time: '2024-02-29T23:59:59.1234567Z', temperature: 'DECLARED_IN_METADATA', epsg: 32724, width: 4, height: 3, cloud: null })
  assert.deepEqual(synthetic.receipt.unmapped.find(row => row.group === 'FUTURE_VENDOR_FIELDS').fields, ['UNKNOWN_PLATFORM_NOTE'])
  assert.equal(synthetic.receipt.metadata.quality.cloud_cover_land_percent, null)
  assert.equal(polar.receipt.metadata.temperature, null)
  report.checks.north = north.response
  report.checks.polar = polar.response
  report.checks.synthetic = synthetic.response
  await refuse('existing receipt protection', 'OUTPUT_CONFLICT', request(fixtures[1].id, 'greenland'))
  const racers = await Promise.all([call(request(real.id, 'concurrent')), call(request(fixtures[1].id, 'concurrent'))])
  assert.equal(racers.filter(row => !row.result.isError).length, 1)
  assert.match(JSON.stringify(racers.find(row => row.result.isError).result.content), /OUTPUT_CONFLICT/)
  assert.equal(sha(readFileSync(join(runs, 'concurrent.json'))), racers.find(row => !row.result.isError).result.value.receipt_sha256)
  assert.equal(sha(readFileSync(join(runs, 'greenland.json'))), north.response.receipt_sha256)
  assert.deepEqual(readdirSync(runs).sort(), ['antarctica.json','concurrent.json','control.json','greenland.json'])
  assert.deepEqual(sourceHashes(), before)
  assert(existsSync(join(runs,'antarctica.json')))
  report.checks.concurrentNoOverwrite = true
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
