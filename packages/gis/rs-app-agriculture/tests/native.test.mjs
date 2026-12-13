/** Exercise the packed USDA crop progress tool in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-agriculture'
const tool = 'agriculture.nass.corn_calendar'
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

test('packed USDA crop progress tool registers and publishes observed planting and emergence intervals in an isolated native host', async t => {
  const inputHashes = () => Object.fromEntries(inputs.flatMap(entry => [entry.declaration, ...entry.reports]).map(asset => asset.path)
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
    { id: 'gis-rs-app-agriculture', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_AGRICULTURE_REPORT, report)
  })
  ctx = await boot('gis-rs-app-agriculture-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('agriculture-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', thresholdPercent = 50, state = 'IA') => ({
    input: inputs[named[name]].declaration.path, state, thresholdPercent, output: 'runs/' + output,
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
  await refuse('unknown source', 'PATH_DENIED', { ...request('equality'), input: 'assets/unknown.json' })
  await refuse('wrong workspace', 'PATH_DENIED', request('equality'), outside)
  await refuse('read-only', 'PATH_DENIED', request('equality'), readOnly)
  await refuse('report passed as declaration', 'INVALID_REQUEST', { ...request('equality'), input: inputs[named.equality].reports[0].path })
  await refuse('path traversal', 'INVALID_REQUEST', request('equality', '../../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('equality'))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('equality'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster = join(workspace, inputs[named.equality].reports[0].path)
  const held = join(workspace, 'assets/held.txt')
  renameSync(raster, held)
  symlinkSync(held, raster)
  try { await refuse('linked report', 'PATH_DENIED', request('equality')) }
  finally { unlinkSync(raster); renameSync(held, raster) }
  await refuse('unsupported state', 'INVALID_REQUEST|one of|enum', request('equality', 'unexpected', 50, 'NY'))
  await refuse('invalid threshold', 'INVALID_REQUEST', request('equality', 'unexpected', 0))
  await refuse('non-integer threshold', 'must be an integer', request('equality', 'unexpected', 50.5))
  for (const [input, code] of [
    ['wrong-schema', 'DECLARATION_INVALID'], ['bad-approval', 'DECLARATION_INVALID'],
    ['unordered', 'DECLARATION_INVALID'], ['changed', 'INPUT_CHANGED'], ['wrong-release', 'RELEASE_MISMATCH'],
    ['wrong-season', 'REPORT_PERIOD'], ['revision', 'REVISION_CONFLICT'], ['regression', 'PROGRESS_REGRESSION'],
    ['inconsistent', 'STAGE_INCONSISTENT'], ['bad-percent', 'PERCENT_INVALID'],
    ['bad-format', 'REPORT_FORMAT'], ['bad-state-row', 'STATE_ROW_INVALID'],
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
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('site', 'cancelled'), current, controller.signal)
    await watch
    assert(worker?.stat && controller.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid + '/cmdline'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])

  async function verify(name, output, thresholdPercent, state) {
    const args = request(name, output, thresholdPercent, state)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.region, 'US-' + args.state)
    assert.equal(value.crop, 'CORN')
    assert.equal(value.thresholdPercent, args.thresholdPercent)
    assert.equal(value.scope, 'STATE_WEEKLY_REPORTED_PROGRESS')
    assert.equal(value.intervalConvention, 'AFTER_EXCLUSIVE_BY_INCLUSIVE')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/nass-corn-calendar-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref), [entry.declaration, ...entry.reports].map(a => a.path))
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['observations.csv', 'summary.json'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    return { value, observations: receipt.observations }
  }
  const site = await verify('site', 'site')
  report.checks.site = site.value
  assert.equal(site.value.reportCount, 5)
  assert.equal(site.value.revisionChecks, 8)
  assert.deepEqual(site.observations.map(item => item.weekEnding), oracle.siteWeeks)
  assert.deepEqual(site.observations.map(item => item.plantedPercent), oracle.sitePlanted)
  assert.deepEqual(site.observations.map(item => item.emergedPercent), oracle.siteEmerged)
  assert.equal(site.value.milestones.planted.byWeekEnding, '2024-05-12')
  assert.equal(site.value.milestones.emerged.byWeekEnding, '2024-05-26')
  const late = await verify('site', 'site-ninety', 90)
  assert.equal(late.value.milestones.planted.byWeekEnding, '2024-06-02')
  assert.equal(late.value.milestones.emerged.status, 'RIGHT_CENSORED')
  const bare = await verify('site', 'site-co', 1, 'CO')
  assert.equal(bare.observations[0].emergedPercent, 0)
  const equality = await verify('equality', 'equality')
  const { status, intervalDays, observedWeeks, unavailableWeeks, ...bracket } = equality.value.milestones.planted
  assert.deepEqual(bracket, oracle.equalityReport)
  assert.equal(status, 'BRACKETED')
  const gap = await verify('gap', 'gap')
  assert.equal(gap.value.missingReportWeeks, 1)
  assert.equal(gap.value.milestones.planted.intervalDays, 14)
  assert.equal(gap.value.milestones.planted.status, 'GAP_BOUNDED')
  for (const [key, expected] of Object.entries(oracle.gapReport)) assert.equal(gap.value.milestones.planted[key], expected)
  const missing = await verify('missing-value', 'missing-value', 30)
  assert.equal(missing.value.milestones.planted.status, 'LEFT_CENSORED')
  assert.equal(missing.value.milestones.emerged.status, 'GAP_BOUNDED')
  assert.equal(missing.value.milestones.emerged.unavailableWeeks, 1)
  assert.equal(missing.observations[1].emergedPercent, null)
  const unavailable = await verify('unavailable', 'unavailable')
  assert.equal(unavailable.value.milestones.emerged.status, 'UNAVAILABLE')
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['equality', 'gap', 'missing-value', 'site', 'site-co', 'site-ninety', 'unavailable'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-agriculture-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
