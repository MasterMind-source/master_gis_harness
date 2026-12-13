/** Exercise the packed leveling tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-survey-adjustment'
const tool = 'survey.adjust_network'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, named, backendPath, backendSha256 } = read('fixture.json')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

function proc(pid, file, reader = readFileSync) {
  try { return reader('/proc/' + pid + '/' + file, 'utf8') }
  catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return ''
    throw error
  }
}

function descendants(parent) {
  const children = proc(parent, 'task/' + parent + '/children').trim().split(/\s+/u).filter(Boolean)
  return children.flatMap(pid => [pid, ...descendants(pid)])
}

test('packed GNU Gama leveling respects Session permission, execution and publication', async t => {
  const hashes = () => Object.fromEntries(inputs.map(asset => [asset.path, sha(readFileSync(join(workspace, asset.path)))]))
  const changed = join(workspace, named.changed.path)
  unlinkSync(changed)
  writeFileSync(changed, 'hash mismatch')
  const before = hashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const profile = resolve('cordis.test.yml')
  const core = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
  ]
  const config = { workspaceRoot: workspace, backendPath, backendSha256, inputs }
  const plugin = { id: 'gis-survey-adjustment', name: pkg, required: true, config }
  const broken = resolve('cordis.bad-backend.yml')
  write(broken, [...core, { ...plugin, config: { ...config, backendSha256: '0'.repeat(64) } }])
  const bootProfile = file => boot('gis-survey-adjustment-native', file, undefined, undefined, pathToFileURL(scope + '/').href)
  const rejected = await bootProfile(broken)
  try { assert.deepEqual(rejected.tools.schemas(), []) }
  finally { await rejected.fiber.dispose() }
  report.checks.backendHashMismatch = true
  write(profile, [...core, plugin])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_SURVEY_ADJUSTMENT_REPORT, report)
  })
  ctx = await bootProfile(profile)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('leveling-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (output = 'unexpected', file = 'stroner-levelling-a') => ({
    input: named[file].path, output: 'runs/' + output,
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
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown.gkf' })
  await refuse('wrong workspace', 'PATH_DENIED', request(), outside)
  await refuse('read-only Session', 'PATH_DENIED', request(), readOnly)
  await refuse('missing runs', 'PATH_DENIED', request())
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request())
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const path = join(workspace, request().input)
  const held = join(workspace, 'assets/held.gkf')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../net.gkf' })
  await refuse('wrong format', 'INVALID_REQUEST', { ...request(), input: 'assets/net.xml' })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('../../outside'))
  for (const [file, code] of Object.entries({
    changed: 'INPUT_CHANGED', 'wrong-weight': 'INVALID_WEIGHT', 'missing-weight': 'INVALID_WEIGHT',
    'duplicate-point': 'INVALID_NETWORK', 'no-fixed-datum': 'INSUFFICIENT_NETWORK', 'unsupported-model': 'INVALID_NETWORK',
    'foreign-endpoint': 'INVALID_NETWORK', disconnected: 'INSUFFICIENT_NETWORK', 'xml-doctype': 'INVALID_NETWORK',
  })) await refuse(file, code, request('unexpected', file))
  assert.deepEqual(readdirSync(runs), [])

  const abort = new AbortController()
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, watch, worker
  // Observe the real solver process after normalization and abort while it is active.
  ctx.subprocess.spawn = spec => {
    const handle = original(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = handle.waitForExit()
      watch = (async () => {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline && !worker) {
          if (existsSync(join(spec.cwd, 'result/normalized.gkf'))) {
            for (const pid of descendants(process.pid)) {
              const exe = basename(proc(pid, 'exe', readlinkSync))
              const state = proc(pid, 'status').match(/^State:\s+(\S)/mu)?.[1]
              if (exe === 'gama-local' && state && state !== 'Z') {
                worker = { pid: Number(pid), exe, state }
                abort.abort()
                return
              }
            }
          }
          await delay(1)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running GNU Gama solver cancellation', 'CANCELLED|aborted', request('cancelled', 'large'), current, abort.signal)
    await watch
    assert(worker && abort.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid, 'status'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])
  const assertClean = () => assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-survey-adjustment-')))
  assertClean()

  async function verify(output, file, testStatus) {
    const args = request(output, file)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.model, 'LEVELING')
    assert.deepEqual(value.reference, { verticalDatum: 'LOCAL:STRONER-DEMO-A', heightType: 'LOCAL', axis: 'H', unit: 'm' })
    assert.equal(value.scientificValidation, 'NOT_EVALUATED')
    assert.equal(value.statistics.pointCount, 8)
    assert.equal(value.statistics.observationCount, 15)
    assert.equal(value.statistics.degreesOfFreedom, 8)
    assert.equal(value.statistics.globalTest.status, testStatus)
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    const resultFile = read(join(workspace, value.adjustmentRef))
    assert.deepEqual(resultFile.statistics, value.statistics)
    assert.equal(resultFile.points.length, 8)
    assert.equal(resultFile.observations.length, 15)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/leveling-adjustment-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.equal(receipt.backend.version, '2.33')
    assert.equal(receipt.backend.executableSha256, backendSha256)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['adjustment.json','gama.xml','normalized.gkf','summary.json'])
    for (const [asset, hash] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, asset))
      assert.deepEqual(hash, { bytes: bytes.length, sha256: sha(bytes) })
    }
    report.checks[output] = value
    return resultFile
  }
  const publicResult = await verify('leveling', 'stroner-levelling-a', 'PASS')
  const explicit = await verify('explicit', 'explicit-stdev', 'PASS')
  for (const [index, point] of publicResult.points.entries()) assert(Math.abs(point.heightM - explicit.points[index].heightM) < 1e-9)
  await verify('global-fail', 'global-fail', 'FAIL')
  const published = readFileSync(join(runs, 'leveling', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('leveling'))
  assert(readFileSync(join(runs, 'leveling', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['explicit', 'global-fail', 'leveling'])
  assertClean()
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
