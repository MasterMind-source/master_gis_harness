/** Exercise the packed AERONET tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-atmosphere'
const tool = 'atmosphere.aeronet.daily_aod500'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, named } = read('fixture.json')
const oracle = read('control-oracle.json')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

function proc(pid, file, reader = readFileSync) {
  try { return reader('/proc/' + pid + '/' + file, 'utf8') }
  catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) return ''
    throw error
  }
}

function descendants(parent) {
  const children = proc(parent, 'task/' + parent + '/children').trim().split(/\s+/u).filter(Boolean)
  return children.flatMap(pid => [pid, ...descendants(pid)])
}

test('packed AERONET tool summarizes approved AERONET UTC days and cleans up', async t => {
  const hashes = () => Object.fromEntries(inputs.map(asset => [asset.path, sha(readFileSync(join(workspace, asset.path)))]))
  const before = hashes()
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
    { id: 'gis-rs-app-atmosphere', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ATMOSPHERE_REPORT, report)
  })
  ctx = await boot('gis-rs-app-atmosphere-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('aeronet-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name = 'site', output = 'unexpected', day = '2024-07-14') => ({
    input: inputs[named[name]].path, output: 'runs/' + output, day,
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
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown/' + basename(inputs[named.site].path) })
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
  const path = join(workspace, inputs[named.site].path)
  const held = join(workspace, 'assets/held.csv')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../' + basename(path) })
  await refuse('wrong format', 'INVALID_REQUEST', { ...request(), input: 'assets/file.tif' })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('site', '../../outside'))
  await refuse('invalid date', 'INVALID_REQUEST', request('site', 'unexpected', '2024-02-30'))
  await refuse('outside approval', 'DAY_OUTSIDE_APPROVAL', request('site', 'unexpected', '2024-07-17'))
  for (const [label, code] of [
    ['daily', 'PRODUCT_MISMATCH'], ['level', 'PRODUCT_MISMATCH'], ['row-quality', 'PRODUCT_MISMATCH'],
    ['site-mismatch', 'SITE_MISMATCH'], ['outside-period', 'INPUT_FORMAT'], ['bad-time', 'INPUT_FORMAT'],
    ['duplicate', 'DUPLICATE_OBSERVATION'], ['malformed', 'INPUT_FORMAT'], ['aod-range', 'VALUE_OUT_OF_RANGE'],
    ['hash', 'INPUT_CHANGED'],
  ]) await refuse(label, code, request(label))
  assert.deepEqual(readdirSync(runs), [])

  const abort = new AbortController()
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, watch, worker
  ctx.subprocess.spawn = spec => {
    const handle = original(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = handle.waitForExit()
      watch = (async () => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          for (const pid of descendants(process.pid)) {
            const exe = basename(proc(pid, 'exe', readlinkSync))
            const state = proc(pid, 'status').match(/^State:\s+(\S)/mu)?.[1]
            if (exe === 'python3.14' && state && state !== 'Z') {
              worker = { pid: Number(pid), exe, state }
              abort.abort()
              return
            }
          }
          await delay(1)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('site', 'cancelled'), current, abort.signal)
    await watch
    assert(worker && abort.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid, 'status'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-atmosphere-')))

  async function verify(args, expected) {
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.site, 'GSFC')
    assert.equal(value.wavelengthNm, 500)
    for (const key of ['day', 'sourceRecords', 'observationCount', 'validCount', 'missingCount', 'status', 'minAod', 'maxAod']) {
      assert.equal(value[key], expected[key], key)
    }
    if (expected.meanAod === null) assert.equal(value.meanAod, null)
    else assert(Math.abs(value.meanAod - expected.meanAod) < 1e-12)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/aeronet-aod500-daily-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['aod500-observations.json', 'summary.json'])
    for (const [file, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, file))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const observations = read(join(workspace, value.observationsRef)).observations
    assert.equal(observations.length, expected.observationCount)
    assert(observations.every(item => item.observedAt.startsWith(args.day) && item.observedAt.endsWith('Z')))
    return { value, observations }
  }
  for (const [name, expected] of Object.entries(oracle)) {
    const dir = name === 'day14' ? 'gsfc' : name
    const result = await verify(request('site', dir, expected.day), expected)
    report.checks[name] = result.value
  }
  const signed = await verify(request('signed', 'synthetic-signed', '2024-07-13'), {
    day: '2024-07-13', status: 'SUMMARIZED', sourceRecords: 2, observationCount: 2,
    validCount: 1, missingCount: 1, meanAod: -0.005, minAod: -0.005, maxAod: -0.005,
  })
  assert.deepEqual(signed.observations.map(row => row.aod), [-0.005, null])
  await verify(request('missing', 'synthetic-missing', '2024-07-13'), {
    day: '2024-07-13', status: 'NO_VALID_500NM', sourceRecords: 2, observationCount: 2,
    validCount: 0, missingCount: 2, meanAod: null, minAod: null, maxAod: null,
  })
  const published = readFileSync(join(runs, 'gsfc', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('site', 'gsfc'))
  assert(readFileSync(join(runs, 'gsfc', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['day12','day13','day15','day16','gsfc','synthetic-missing','synthetic-signed'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-atmosphere-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
