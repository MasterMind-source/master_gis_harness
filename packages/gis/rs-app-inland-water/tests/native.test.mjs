/** Exercise the packed inland water chlorophyll tool in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-inland-water'
const tool = 'inland_water.chlorophyll.two_band'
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

test('packed inland water tool registers and publishes point chlorophyll estimates in an isolated native host', async t => {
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
    { id: 'gis-rs-app-inland-water', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_INLAND_WATER_REPORT, report)
  })
  ctx = await boot('gis-rs-app-inland-water-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('inland-water-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected') => ({
    input: inputs[named[name]].declaration.path, output: 'runs/' + output,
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
  await refuse('foreign output path', 'INVALID_REQUEST', { ...request('control'), output: 'assets/result' })
  for (const [input, code] of [
    ['wrong-schema', 'DECLARATION_INVALID'], ['wrong-units', 'DECLARATION_INVALID'],
    ['wrong-wavelengths', 'DECLARATION_INVALID'], ['wrong-quantity', 'DECLARATION_INVALID'],
    ['wrong-quality', 'DECLARATION_INVALID'], ['bad-approval', 'DECLARATION_INVALID'], ['changed', 'INPUT_CHANGED'],
    ['duplicate', 'SAMPLE_ID_INVALID'], ['bad-id', 'SAMPLE_ID_INVALID'], ['qc-range', 'QC_VALUE_INVALID'],
    ['rrs-inf', 'RRS_VALUE_INVALID'], ['rrs-range', 'RRS_VALUE_INVALID'], ['bad-format', 'CSV_FORMAT'],
    ['bad-columns', 'CSV_FORMAT'], ['empty-series', 'CSV_FORMAT'], ['row-budget', 'BUDGET_EXCEEDED'],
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

  async function verify(name, output) {
    const args = request(name, output)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.sampleSet, name === 'site' ? 'Taihu' : name)
    assert.equal(value.scope, 'POINT_MODEL_ESTIMATE')
    assert.equal(value.estimateUnit, 'ug/L')
    assert.equal(value.reflectanceUnit, 'sr-1')
    assert.deepEqual(value.wavelengthsNm, [665, 709])
    assert.equal(value.model.doi, '10.3390/rs61211689')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/inland-water-chlorophyll-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref), [entry.declaration, entry.data].map(a => a.path))
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['chlorophyll.csv', 'summary.json'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const rows = readFileSync(join(workspace, value.observationsRef), 'utf8').trimEnd().split('\n').slice(1)
      .map(line => line.split(','))
    return { value, rows }
  }
  const site = await verify('site', 'site')
  assert.equal(site.value.sampleCount, 197)
  assert.equal(site.value.counts.QC_FLAGGED, 84)
  assert.equal(site.rows.length, 197)
  assert.equal(site.rows[0][0], 'GID_2747')
  report.checks.site = site.value
  const control = await verify('control', 'control')
  for (const [key, item] of Object.entries(oracle.summary)) assert.deepEqual(control.value[key], item)
  assert.deepEqual(control.rows, oracle.rows)
  const unavailable = await verify('unavailable', 'unavailable')
  assert.deepEqual(unavailable.rows, [['unavailable', 'QC_UNKNOWN', '', '']])
  assert.equal(unavailable.value.minEstimatedChlaUgL, null)
  assert.equal(unavailable.value.maxEstimatedChlaUgL, null)
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'site', 'unavailable'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-inland-water-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
