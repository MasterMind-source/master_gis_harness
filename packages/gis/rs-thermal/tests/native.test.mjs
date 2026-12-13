/** Exercise the packed thermal decoder in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-thermal'
const tool = 'raster.thermal.decode_surface_temperature'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, named } = read('fixture.json')
const oracle = read('control-oracle.json')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

function proc(path) {
  try { return readFileSync('/proc/' + path, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return ''
    throw error
  }
}

function descendants(parent) {
  const children = proc(parent + '/task/' + parent + '/children').trim().split(/\s+/u).filter(Boolean)
  return children.flatMap(pid => [pid, ...descendants(pid)])
}

test('packed thermal decoder registers and publishes temperature and uncertainty in an isolated native host', async t => {
  const inputHashes = () => Object.fromEntries(inputs.flatMap(entry => Object.values(entry)).map(asset => asset.path)
    .map(path => [path, sha(readFileSync(join(workspace, path)))]))
  const before = inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const profile = resolve('cordis.test.yml')
  write(profile, [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'gis-rs-thermal', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_THERMAL_REPORT, report)
  })
  ctx = await boot('gis-rs-thermal-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('thermal-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', unit = 'K', maxUncertaintyCentiK = 230) => ({
    input: inputs[named[name]].declaration.path, unit, maxUncertaintyCentiK, output: 'runs/' + output,
  })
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
  await refuse('unknown source', 'PATH_DENIED', { ...request('control'), input: 'assets/unknown.json' })
  await refuse('wrong workspace', 'PATH_DENIED', request('control'), outside)
  await refuse('read-only', 'PATH_DENIED', request('control'), readOnly)
  await refuse('raster passed as declaration', 'INVALID_REQUEST', { ...request('control'), input: 'assets/control-src/LC08_L2SP_044034_20240703_20240711_02_T1_ST_B10.TIF' })
  await refuse('path traversal', 'INVALID_REQUEST', request('control', '../../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('control'))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('control'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster = join(workspace, 'assets/control-src/LC08_L2SP_044034_20240703_20240711_02_T1_ST_B10.TIF')
  const held = join(workspace, 'assets/held.tif')
  renameSync(raster, held)
  symlinkSync(held, raster)
  try { await refuse('linked raster', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(raster); renameSync(held, raster) }
  await refuse('invalid unit', 'INVALID_REQUEST|one of|enum', request('control', 'unexpected', 'F'))
  await refuse('invalid uncertainty limit', 'INVALID_REQUEST', request('control', 'unexpected', 'K', 32768))
  for (const [input, code] of [
    ['wrong-version', 'DECLARATION_INVALID'], ['wrong-family', 'DECLARATION_INVALID'],
    ['bad-hash', 'DECLARATION_INVALID'], ['changed', 'INPUT_CHANGED'], ['changed-raster', 'INPUT_CHANGED'],
    ['bad-grid', 'GRID_MISMATCH'], ['bad-type', 'BAND_INVALID'], ['bad-filename', 'BAND_MISMATCH'],
    ['invalid-raster', 'INVALID_RASTER'], ['outside', 'WINDOW_OUTSIDE'], ['too-large', 'DECLARATION_INVALID'],
    ['invalid-calibration', 'INVALID_CALIBRATION'], ['sr-only', 'UNSUPPORTED_PRODUCT'],
    ['invalid-time', 'INVALID_METADATA'], ['no-valid', 'NO_VALID_PIXELS'],
  ]) await refuse(input, code, request(input))
  assert.deepEqual(readdirSync(runs), [])

  const controller = new AbortController()
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, watch, worker
  ctx.subprocess.spawn = spec => {
    const handle = original(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = handle.waitForExit()
      watch = (async () => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          const pid = descendants(process.pid).find(pid => proc(pid + '/cmdline')
            .startsWith('/usr/bin/python3\0-I\0-S\0-B\0/backend.py\0'))
          if (pid) {
            worker = { pid, stat: proc(pid + '/stat') }
            controller.abort()
            return
          }
          await delay(2)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('cancel', 'cancelled'), current, controller.signal)
    await watch
    assert(worker?.stat && controller.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid + '/cmdline'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])

  async function verify(name, output, unit = 'K') {
    const args = request(name, output, unit)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.band, 'ST_B10')
    assert.equal(value.temperatureUnit, unit === 'C' ? 'degC' : 'K')
    assert.equal(value.uncertaintyUnit, 'K')
    assert.equal(value.noData, 'NaN')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.pixels, Object.values(value.counts).reduce((sum, count) => sum + count, 0))
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/landsat-temperature-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref).sort(), Object.values(entry).map(a => a.path).sort())
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['summary.json', 'temperature.tif', 'uncertainty.tif'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    return value
  }
  report.checks.site = await verify('site', 'site')
  assert.equal(report.checks.site.counts.valid, 51422)
  assert.equal(report.checks.site.counts.uncertaintyAboveLimit, 14114)
  assert.equal(report.checks.site.epsg, 32610)
  assert.deepEqual(report.checks.site.geotransform, [566535,30,0,4192215,0,-30])
  report.checks.controlK = await verify('control', 'control-k')
  report.checks.controlC = await verify('control', 'control-c', 'C')
  assert.deepEqual(report.checks.controlK.counts, oracle.counts)
  assert.deepEqual(report.checks.controlK.counts, report.checks.controlC.counts)
  assert(readFileSync(join(runs, 'control-k', 'uncertainty.tif')).equals(readFileSync(join(runs, 'control-c', 'uncertainty.tif'))))
  assert(Math.abs(report.checks.controlK.temperatureRange[0] - report.checks.controlC.temperatureRange[0] - 273.15) < 0.00005)
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control-c', 'control-k', 'site'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-thermal-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
