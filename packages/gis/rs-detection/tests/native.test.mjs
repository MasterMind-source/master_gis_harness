/** Exercise the packed template detector in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-detection'
const tool = 'raster.detect_template'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, named } = read('fixture.json')
const labels = read('labels.json')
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

test('packed template detector registers and publishes boxes in an isolated native host', async t => {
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
    { id: 'gis-rs-detection', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_DETECTION_REPORT, report)
  })
  ctx = await boot('gis-rs-detection-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('detection-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', maxMeanDifferenceDn = 0, overlapPercent = 49) => ({
    input: inputs[named[name]].declaration.path, maxMeanDifferenceDn, overlapPercent, output: 'runs/' + output,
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
  await refuse('unknown source', 'PATH_DENIED', { ...request('strip'), input: 'assets/unknown.json' })
  await refuse('wrong workspace', 'PATH_DENIED', request('strip'), outside)
  await refuse('read-only', 'PATH_DENIED', request('strip'), readOnly)
  await refuse('invalid DN threshold', 'INVALID_REQUEST', request('strip', 'unexpected', -1))
  await refuse('invalid overlap', 'INVALID_REQUEST', request('strip', 'unexpected', 0, 101))
  await refuse('raster passed as declaration', 'INVALID_REQUEST', { ...request('strip'), input: 'assets/strip-scene.tif' })
  await refuse('path traversal', 'INVALID_REQUEST', request('strip', '../../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('strip'))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('strip'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster = join(workspace, 'assets/strip-scene.tif')
  const held = join(workspace, 'assets/held.tif')
  renameSync(raster, held)
  symlinkSync(held, raster)
  try { await refuse('linked raster', 'PATH_DENIED', request('strip')) }
  finally { unlinkSync(raster); renameSync(held, raster) }
  for (const [input, code] of [
    ['changed-declaration', 'INPUT_CHANGED'], ['wrong-version', 'DECLARATION_INVALID'],
    ['wrong-band', 'DECLARATION_INVALID'], ['wrong-time', 'DECLARATION_INVALID'],
    ['mismatched-hash', 'DECLARATION_INVALID'], ['changed-raster', 'INPUT_CHANGED'],
    ['missing-mask', 'MASK_INVALID'], ['wrong-unit', 'BAND_INVALID'], ['scaled', 'BAND_INVALID'],
    ['wrong-grid', 'GRID_MISMATCH'], ['wrong-resolution', 'UNSUPPORTED_GRID'], ['empty', 'NO_ELIGIBLE_WINDOWS'],
    ['constant-template', 'TEMPLATE_INVALID'], ['masked-template', 'TEMPLATE_INVALID'],
    ['oversize', 'BUDGET_EXCEEDED'], ['too-many-candidates', 'BUDGET_EXCEEDED'],
    ['comparison-budget', 'BUDGET_EXCEEDED'], ['not-tiff', 'INVALID_RASTER'],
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

  async function verify(name, output, expected, maxMeanDifferenceDn = 0, overlapPercent = 49) {
    const args = request(name, output, maxMeanDifferenceDn, overlapPercent)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.band, 'SR_B4')
    assert.equal(value.boxConvention, 'ZERO_BASED_XY_PIXEL_EDGES_MAX_EXCLUSIVE')
    assert.equal(value.score, 'SUM_ABSOLUTE_DN_DIFFERENCE')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.detectionCount, expected.length)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/landsat-template-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref).sort(), Object.values(entry).map(a => a.path).sort())
    for (const input of receipt.inputs) assert.equal(input.sha256, before[input.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['detections.csv', 'summary.json'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const rows = readFileSync(join(workspace, value.detectionsTable), 'utf8').trim().split('\n')
    assert.equal(rows.shift(), 'detection_id,x_min,y_min,x_max_exclusive,y_max_exclusive,sum_abs_dn')
    assert.deepEqual(rows.map(row => row.split(',').map(Number)), expected.map((row, index) => [index + 1, ...row]))
    return value
  }
  report.checks.oakland = await verify('oakland', 'oakland', labels.oakland)
  report.checks.control = await verify('oakland-control', 'oakland-control', labels.composite, 2)
  await verify('oakland-control', 'oakland-repeat', labels.composite, 2)
  report.checks.deterministic = readFileSync(join(runs, 'oakland-control', 'detections.csv'))
    .equals(readFileSync(join(runs, 'oakland-repeat', 'detections.csv')))
  assert(report.checks.deterministic)
  report.checks.suppressed = await verify('strip', 'strip-suppressed', labels.strip_suppressed)
  assert.equal(report.checks.suppressed.candidateCount, 5)
  assert.equal(report.checks.suppressed.suppressedCount, 2)
  report.checks.equalIou = await verify('strip', 'strip-equality', labels.strip_equality, 0, 50)
  assert.equal(report.checks.equalIou.suppressedCount, 0)
  report.checks.emptyTable = await verify('flat', 'flat', labels.flat)
  const published = readFileSync(join(runs, 'oakland', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('oakland', 'oakland'))
  assert(readFileSync(join(runs, 'oakland', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['flat', 'oakland', 'oakland-control', 'oakland-repeat', 'strip-equality', 'strip-suppressed'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-detection-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
