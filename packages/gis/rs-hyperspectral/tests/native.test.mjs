/** Exercise the published spectral-angle tool in a native DSH Loader and executor. */
import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-hyperspectral'
const tool = 'spectral.match_angle'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const { inputs, named } = read('fixture.json')
const oracle = read('control-oracle.json')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed spectral angle matcher works alone in an isolated native host', async t => {
  const inputHashes = () => Object.fromEntries(inputs.map(({path}) => [path, hash(readFileSync(join(workspace, path)))]))
  const before = inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const profile = resolve('cordis.test.yml')
  write(profile, [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'gis-rs-hyperspectral', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_HYPERSPECTRAL_REPORT, report)
  })
  ctx = await boot('gis-rs-hyperspectral-native', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('hyperspectral-session', workspace)
  const outside = agent('outside-session', process.cwd())
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name, output = 'unexpected', top = 2) => ({
    input: inputs[named[name]].path, top, output: 'runs/' + output + '.json',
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
  await refuse('unknown source', 'PATH_DENIED', { ...request('control'), input: 'assets/unapproved.json' })
  await refuse('wrong workspace', 'PATH_DENIED', request('control'), outside)
  await refuse('read-only', 'PATH_DENIED', request('control'), readOnly)
  await refuse('invalid top', 'INVALID_REQUEST', request('control', 'unexpected', 11))
  await refuse('source traversal', 'INVALID_REQUEST', { ...request('control'), input: 'assets/../control.json' })
  await refuse('output traversal', 'INVALID_REQUEST', request('control', '../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('control'))
  const outsideRuns = resolve('outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('control'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const control = join(workspace, 'assets/control.json')
  const linked = join(workspace, 'assets/linked.json')
  renameSync(control, linked)
  symlinkSync(linked, control)
  try { await refuse('symlink input', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(control); renameSync(linked, control) }
  linkSync(control, linked)
  try { await refuse('hard-linked input', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(linked) }
  for (const [input, code] of [
    ['wrong-version', 'INVALID_INPUT'], ['wrong-unit', 'INVALID_INPUT'], ['wrong-scale', 'INVALID_INPUT'],
    ['unordered', 'INVALID_INPUT'], ['zero-fwhm', 'INVALID_INPUT'], ['short-spectrum', 'INVALID_INPUT'],
    ['duplicate-id', 'INVALID_INPUT'], ['negative', 'INVALID_INPUT'], ['too-many', 'INVALID_INPUT'],
    ['few-bands', 'INSUFFICIENT_BANDS'], ['zero-query', 'ZERO_QUERY'],
    ['no-comparable', 'NO_COMPARABLE_REFERENCE'], ['changed', 'INPUT_CHANGED'],
  ]) await refuse(input, code, request(input))
  assert.deepEqual(readdirSync(runs), [])

  const controller = new AbortController()
  let rankingYields = 0
  const monitor = createHook({
    init(_asyncId, type) {
      if (type !== 'Immediate' || !new Error().stack?.includes('rankSpectra')) return
      if (++rankingYields === 2) queueMicrotask(() => controller.abort())
    },
  })
  monitor.enable()
  try {
    await refuse('in-flight spectral ranking cancellation', 'CANCELLED|aborted', request('cancel', 'cancelled'), current, controller.signal)
    assert.equal(rankingYields, 2)
    assert(controller.signal.aborted)
    assert.deepEqual(readdirSync(runs), [])
    report.checks.cancelledWhileRanking = true
  } finally {
    monitor.disable()
  }

  async function verify(input, output, top) {
    const args = request(input, output, top)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.angleUnit, 'rad')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.inputBands, value.bandsUsed + value.badBands + value.queryMissingBands)
    const path = join(workspace, value.receiptRef)
    const receipt = read(path)
    assert.equal(value.receiptSha256, hash(readFileSync(path)))
    assert.equal(receipt.schema_id, 'gis-harness/reflectance-angle-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.input.sha256, before[args.input])
    assert.deepEqual(receipt.matches, value.matches)
    assert.equal(value.returned, receipt.matches.length)
    assert.equal(value.total, receipt.ranked.length)
    assert.equal(value.references, receipt.ranked.length + receipt.rejected.length)
    assert.equal(value.truncated, value.returned < value.total)
    return { value, receipt }
  }
  const real = await verify('usgs', 'usgs', 3)
  const repeat = await verify('usgs', 'usgs-repeat', 5)
  assert.deepEqual(repeat.receipt.ranked, real.receipt.ranked)
  assert.deepEqual(real.value.matches.map(match => match.id), ['kaolinite-cm5', 'kaolinite-cm7', 'dickite'])
  assert.equal(real.value.bandsUsed, 194)
  assert.equal(real.value.badBands, 30)
  const controlResult = await verify('control', 'control', 4)
  assert.deepEqual(controlResult.receipt.retainedBandIndices, oracle.retained)
  assert.deepEqual(controlResult.receipt.rejected.map(row => [row.id, row.reason]), oracle.rejected)
  for (const [index, {id, angleRad}] of controlResult.receipt.ranked.entries()) {
    assert.equal(id, oracle.ranked[index][0])
    assert(Math.abs(angleRad - oracle.ranked[index][1]) <= 1e-15)
  }
  const published = readFileSync(join(runs, 'usgs.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('usgs', 'usgs', 3))
  assert(readFileSync(join(runs, 'usgs.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control.json', 'usgs-repeat.json', 'usgs.json'])
  report.checks.real = real.value
  report.checks.control = controlResult.value
  report.checks.deterministic = true
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
