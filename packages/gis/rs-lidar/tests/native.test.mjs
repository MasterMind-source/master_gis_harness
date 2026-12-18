/** Exercise the packed GEDI waveform reader in an isolated DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-lidar'
const tool = 'lidar.gedi.rx_waveform'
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

test('packed GEDI waveform reader registers and publishes samples and source records in an isolated native host', async t => {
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
    { id: 'gis-rs-lidar', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_LIDAR_REPORT, report)
  })
  ctx = await boot('gis-rs-lidar-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('lidar-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const siteShot = '19640119300108616'
  const request = (name, output = 'unexpected', shotNumber = name === 'site' ? siteShot : oracle.shotNumber) => ({
    input: inputs[named[name]].declaration.path, beam: 'BEAM0001', shotNumber, output: 'runs/' + output,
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
  await refuse('HDF5 passed as declaration', 'INVALID_REQUEST', { ...request('control'), input: inputs[named.control].waveform.path })
  await refuse('path traversal', 'INVALID_REQUEST', request('control', '../../outside'))
  await refuse('absent runs', 'PATH_DENIED', request('control'))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked runs', 'PATH_DENIED', request('control'))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  const waveform = join(workspace, inputs[named.control].waveform.path)
  const held = join(workspace, 'assets/held.h5')
  renameSync(waveform, held)
  symlinkSync(held, waveform)
  try { await refuse('linked HDF5', 'PATH_DENIED', request('control')) }
  finally { unlinkSync(waveform); renameSync(held, waveform) }
  await refuse('unsupported beam name', 'INVALID_REQUEST|enum|one of', { ...request('control'), beam: 'BEAM0100' })
  await refuse('valid beam absent', 'BEAM_MISSING', { ...request('site'), beam: 'BEAM0000' })
  await refuse('numeric shot loses precision', 'INVALID_REQUEST|string', request('control', 'unexpected', Number(oracle.shotNumber)))
  await refuse('shot uint64 overflow', 'INVALID_REQUEST', request('control', 'unexpected', '18446744073709551616'))
  await refuse('absent shot', 'SHOT_MISSING', request('control', 'unexpected', '18446744073709551615'))
  for (const [input, code] of [
    ['wrong-schema', 'DECLARATION_INVALID'], ['bad-approval', 'DECLARATION_INVALID'],
    ['changed', 'INPUT_CHANGED'], ['invalid', 'INVALID_HDF5'], ['version', 'PRODUCT_MISMATCH'],
    ['duplicate', 'SHOT_AMBIGUOUS'], ['alignment', 'SHOT_ALIGNMENT'], ['range', 'WAVEFORM_RANGE'],
    ['nan', 'INVALID_WAVEFORM'], ['stale', 'QUALITY_EXCLUDED'], ['degraded', 'QUALITY_EXCLUDED'],
    ['epoch', 'INVALID_TIME'], ['height', 'INVALID_ENDPOINT'], ['type', 'DATASET_INVALID'],
    ['missing', 'DATASET_INVALID'],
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

  async function verify(name, output, shotNumber) {
    const args = request(name, output, shotNumber)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.session_id, current.id)
    assert.equal(value.call_id, id)
    assert.equal(value.shotNumber, args.shotNumber)
    assert.equal(value.beam, args.beam)
    assert.equal(value.horizontalCrs, 'OGC:CRS84')
    assert.equal(value.verticalDatum, 'WGS84_ELLIPSOID')
    assert.equal(value.sampleEncoding, 'FLOAT32_ADC_COUNTS')
    assert.equal(value.binIndexOrigin, 0)
    assert.equal(value.storageIndexOrigin, 1)
    assert.equal(value.timeEncoding, 'SECONDS_SINCE_MASTER_GPS_EPOCH')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/gedi-rx-receipt@1.0')
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    const entry = inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i => i.ref).sort(), Object.values(entry).map(a => a.path).sort())
    for (const item of receipt.inputs) assert.equal(item.sha256, before[item.ref])
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['summary.json', 'waveform.csv'])
    for (const [ref, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, ref))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    return value
  }
  report.checks.site = await verify('site', 'site')
  assert.equal(report.checks.site.sampleCount, 755)
  assert.equal(report.checks.site.storageStartOneBased, 761)
  assert.equal(report.checks.site.shotRowZeroBased, 1)
  assert.equal(report.checks.site.storageSampleCount, 12330)
  report.checks.control = await verify('control', 'control')
  const { samples, ...expected } = oracle
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(report.checks.control[key], value)
  assert.equal(readFileSync(join(runs, 'control', 'waveform.csv'), 'utf8'),
    'bin_index,adc_count\n' + samples.map((value, index) => index + ',' + value).join('\n') + '\n')
  report.checks.first = await verify('site', 'first', '19640119100108615')
  assert.equal(report.checks.first.storageStartOneBased, 1)
  assert.equal(report.checks.first.sampleCount, 760)
  const published = readFileSync(join(runs, 'site', 'receipt.json'))
  await refuse('result preservation', 'OUTPUT_CONFLICT', request('site', 'site'))
  assert(readFileSync(join(runs, 'site', 'receipt.json')).equals(published))
  assert.deepEqual(inputHashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'first', 'site'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-lidar-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
