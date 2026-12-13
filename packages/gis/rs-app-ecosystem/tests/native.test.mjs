/** Exercise the packed FLUXNET daily NEE tool in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-ecosystem'
const tool = 'ecosystem.fluxnet.daily_nee'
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

test('packed FLUXNET tool registers and publishes signed quality-gated daily totals in an isolated native host', async t => {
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
    { id: 'gis-rs-app-ecosystem', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ECOSYSTEM_REPORT, report)
  })
  ctx = await boot('gis-rs-app-ecosystem-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('ecosystem-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', startDate = '2000-02-27', endDate = '2000-03-05', minQualityPercent = 75) => ({
    input: inputs[named[name]].declaration.path, startDate, endDate, minQualityPercent, output: 'runs/' + output,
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
  await refuse('CSV passed as declaration', 'INVALID_REQUEST', { ...request('control'), input: inputs[named.control].data.path })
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
  const held = join(workspace, 'assets/held.csv')
  renameSync(source, held)
  symlinkSync(held, source)
  try { await refuse('linked CSV', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(source); renameSync(held, source) }
  await refuse('invalid calendar date', 'INVALID_REQUEST', request('control', 'unexpected', '2000-02-30'))
  await refuse('invalid threshold', 'INVALID_REQUEST', request('control', 'unexpected', '2000-02-27', '2000-03-05', -1))
  await refuse('non-integer threshold', 'must be an integer', request('control', 'unexpected', '2000-02-27', '2000-03-05', 75.5))
  await refuse('reversed dates', 'WINDOW_INVALID', request('control', 'unexpected', '2000-03-05', '2000-02-27'))
  await refuse('window too long', 'WINDOW_INVALID', request('control', 'unexpected', '2000-01-01', '2001-01-01'))
  await refuse('outside product years', 'WINDOW_OUTSIDE', request('control', 'unexpected', '1999-12-31', '2000-01-01'))
  for (const [input, code] of [
    ['wrong-schema', 'DECLARATION_INVALID'], ['wrong-time', 'DECLARATION_INVALID'], ['wrong-units', 'DECLARATION_INVALID'],
    ['wrong-product', 'DECLARATION_INVALID'], ['wrong-version', 'DECLARATION_INVALID'], ['bad-approval', 'DECLARATION_INVALID'],
    ['changed', 'INPUT_CHANGED'], ['duplicate', 'DAILY_SERIES_INVALID'], ['disordered', 'DAILY_SERIES_INVALID'],
    ['bad-date', 'DAILY_SERIES_INVALID'], ['outside-year', 'DAILY_SERIES_INVALID'], ['qc-range', 'QC_VALUE_INVALID'],
    ['nee-inf', 'NEE_VALUE_INVALID'], ['bad-format', 'CSV_FORMAT'], ['bad-columns', 'CSV_FORMAT'], ['empty-series', 'CSV_FORMAT'],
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
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('site', 'cancelled', '2002-01-01', '2002-12-31', 60), current, controller.signal)
    await watch
    assert(worker?.stat && controller.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid + '/cmdline'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])

  async function verify(name, output, startDate, endDate, minQualityPercent) {
    const args = request(name, output, startDate, endDate, minQualityPercent)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.product, 'FLUXNET2015_FULLSET_DD')
    assert.equal(value.site, name === 'site' ? 'US-KS1' : 'ZZ-TST')
    assert.equal(value.minQualityPercent, args.minQualityPercent)
    assert.equal(value.scope, 'TOWER_PROCESSED_DAILY_PRODUCT')
    assert.equal(value.timeBasis, 'LOCAL_STANDARD_TIME')
    assert.equal(value.signConvention, 'POSITIVE_TO_ATMOSPHERE')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/fluxnet-daily-nee-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref), [entry.declaration, entry.data].map(a => a.path))
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['daily-nee.csv', 'summary.json'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    return value
  }
  const site = await verify('site', 'site', '2002-06-15', '2002-06-18', 60)
  assert.equal(site.coverage, 'COMPLETE')
  assert.equal(site.direction, 'NET_RELEASE')
  assert.equal(site.netGCarbonPerM2, '5.37079')
  const siteUptake = await verify('site', 'site-uptake', '2002-03-06', '2002-03-12', 60)
  assert.equal(siteUptake.direction, 'NET_UPTAKE')
  const sitePartial = await verify('site', 'site-partial', '2002-06-15', '2002-06-21', 60)
  assert.equal(sitePartial.coverage, 'PARTIAL')
  assert.equal(sitePartial.acceptedDaySumGCarbonPerM2, site.netGCarbonPerM2)
  assert.equal(sitePartial.netGCarbonPerM2, null)
  assert.equal(sitePartial.counts.LOW_QC, 3)
  report.checks.site = site
  report.checks.siteUptake = siteUptake
  report.checks.sitePartial = sitePartial
  const control = await verify('control', 'control')
  const zero = await verify('control', 'zero', '2000-02-27', '2000-02-28', 75)
  const unavailable = await verify('control', 'unavailable', '2000-03-01', '2000-03-05', 100)
  const precision = await verify('bookends', 'precision', '2000-01-01', '2000-12-31', 0)
  for (const [value, expected] of [[control, oracle.partial], [zero, oracle.zero],
    [unavailable, oracle.unavailable], [precision, oracle.precision]]) {
    for (const [key, item] of Object.entries(expected)) assert.deepEqual(value[key], item)
  }
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'precision', 'site', 'site-partial', 'site-uptake', 'unavailable', 'zero'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-ecosystem-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
