/** Exercise the packed coastal tide comparison tool in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-coastal-ocean'
const tool = 'coastal_ocean.tide.compare'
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

test('packed coastal ocean tool registers and compares verified gauge levels in an isolated native host', async t => {
  const inputHashes = () => Object.fromEntries(inputs.flatMap(entry => [entry.declaration, entry.data]).map(asset => asset.path)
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
    { id: 'gis-rs-app-coastal-ocean', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_COASTAL_OCEAN_REPORT, report)
  })
  ctx = await boot('gis-rs-app-coastal-ocean-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('coastal-ocean-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', firstUtc = '2000-01-01T00:03:00Z',
    secondUtc = '2000-01-01T00:06:00Z', maxDeltaMm = 100) => ({
    input: inputs[named[name]].declaration.path, firstUtc, secondUtc, maxDeltaMm, output: 'runs/' + output,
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
  await refuse('gauge passed as declaration', 'PATH_DENIED', { ...request('control'), input: inputs[named.control].data.path })
  await refuse('path traversal', 'INVALID_REQUEST', request('control', '../../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('control'))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('control'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const source = join(workspace, inputs[named.control].data.path)
  const held = join(workspace, 'assets/held.json')
  renameSync(source, held)
  symlinkSync(held, source)
  try { await refuse('linked gauge file', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(source); renameSync(held, source) }
  await refuse('foreign output path', 'INVALID_REQUEST', { ...request('control'), output: 'assets/result' })
  await refuse('offset rejected', 'INVALID_REQUEST', { ...request('control'), firstUtc: '2000-01-01T00:03:00+00:00' })
  await refuse('impossible date', 'INVALID_REQUEST', { ...request('control'), firstUtc: '2001-02-29T00:03:00Z' })
  await refuse('fraction too precise', 'INVALID_REQUEST', { ...request('control'), firstUtc: '2000-01-01T00:03:00.1234567Z' })
  await refuse('negative threshold', 'INVALID_REQUEST', { ...request('control'), maxDeltaMm: -1 })
  for (const [input, code] of [
    ['wrong-schema', 'DECLARATION_INVALID'], ['wrong-units', 'DECLARATION_INVALID'],
    ['wrong-datum', 'DECLARATION_INVALID'], ['wrong-epoch', 'DECLARATION_INVALID'],
    ['wrong-time', 'DECLARATION_INVALID'], ['wrong-product', 'DECLARATION_INVALID'],
    ['source-conflict', 'DECLARATION_INVALID'], ['bad-approval', 'DECLARATION_INVALID'], ['changed', 'INPUT_CHANGED'],
    ['wrong-station', 'STATION_MISMATCH'], ['duplicate-time', 'SERIES_TIME_INVALID'],
    ['off-grid', 'SERIES_TIME_INVALID'], ['wrong-order', 'SERIES_TIME_INVALID'],
    ['bad-flags', 'QUALITY_FORMAT'], ['bad-level', 'WATER_LEVEL_INVALID'], ['bad-structure', 'SOURCE_FORMAT'],
    ['duplicate-key', 'SOURCE_FORMAT'], ['row-budget', 'BUDGET_EXCEEDED'],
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
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('site', 'cancelled', oracle.site.firstUtc, oracle.site.secondUtc, 700), current, controller.signal)
    await watch
    assert(worker?.stat && controller.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid + '/cmdline'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])

  async function verify(name, output, firstUtc, secondUtc, maxDeltaMm) {
    const args = request(name, output, firstUtc, secondUtc, maxDeltaMm)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.station.id, name === 'site' ? '9414290' : '9999999')
    assert.equal(value.scope, 'GAUGE_ONLY')
    assert.equal(value.levelUnit, 'm')
    assert.equal(value.timeBasis, 'UTC')
    assert.equal(value.datum, 'MLLW')
    assert.equal(value.datumEpoch, '1983-2001')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.maxDeltaMm, args.maxDeltaMm)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/coastal-tide-pair-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref), [entry.declaration, entry.data].map(a => a.path))
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['summary.json', 'tide-match.json'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const artifact = read(join(workspace, value.matchesRef))
    for (const key of ['first', 'second']) {
      const { before, after, ...match } = artifact[key]
      assert.deepEqual(value[key], match)
    }
    return { value, artifact }
  }
  function check(value, control) {
    const { firstUtc, secondUtc, first, second, ...summary } = control
    for (const [key, item] of Object.entries(summary)) assert.equal(value[key], item)
    assert.equal(value.first.levelM, first)
    assert.equal(value.second.levelM, second)
  }
  const site = await verify('site', 'site', oracle.site.firstUtc, oracle.site.secondUtc, 700)
  check(site.value, oracle.site)
  assert.deepEqual([site.value.first.state, site.value.second.state], ['INTERPOLATED', 'INTERPOLATED'])
  assert.equal(site.value.sourceObservations, 7440)
  assert.equal(site.artifact.first.before.utc, '2023-10-21T18:42:00Z')
  assert.equal(site.artifact.second.after.utc, '2023-10-29T18:48:00Z')
  report.checks.site = site.value
  const siteWithin = await verify('site', 'site-within', oracle.site.firstUtc, oracle.site.secondUtc, 720)
  assert.equal(siteWithin.value.pairStatus, 'WITHIN_TOLERANCE')
  const control = await verify('control', 'control')
  check(control.value, oracle.equality)
  assert.deepEqual([control.value.first.state, control.value.second.state], ['INTERPOLATED', 'EXACT'])
  const reverse = await verify('control', 'reverse', '2000-01-01T00:06:00Z', '2000-01-01T00:00:00Z', 200)
  check(reverse.value, oracle.reverse)
  const rounded = await verify('control', 'rounded', '2000-01-01T00:06:00Z', '2000-01-01T00:15:00Z', 0)
  check(rounded.value, oracle.rounded)
  const unavailable = await verify('control', 'unavailable', '2000-01-01T00:54:00Z', '1999-12-31T23:59:59.9Z', 0)
  check(unavailable.value, oracle.unavailable)
  assert.deepEqual([unavailable.value.first.state, unavailable.value.second.state], ['GAP', 'OUTSIDE_SERIES'])
  for (const [minute, reason] of [['24', 'inferred'], ['27', 'dirty interpolation'], ['30', 'preliminary'],
    ['36', 'missing observation'], ['42', 'unknown flags'], ['66', 'unknown quality']]) {
    const utc = minute === '66' ? '2000-01-01T01:06:00Z' : '2000-01-01T00:' + minute + ':00Z'
    const output = await verify('control', 'qc-' + minute, utc, '2000-01-01T00:06:00Z', 100)
    assert.equal(output.value.first.state, 'QUALITY_REJECTED', reason)
    assert.equal(output.value.first.levelM, null)
    assert.equal(output.value.pairStatus, 'UNAVAILABLE')
  }
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'qc-24', 'qc-27', 'qc-30', 'qc-36', 'qc-42', 'qc-66', 'reverse', 'rounded', 'site', 'site-within', 'unavailable'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-coastal-ocean-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
