/** Exercise the packed CEMS flood tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-flood'
const tool = 'flood.cems.delineation_area'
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

test('packed CEMS flood tool summarizes approved CEMS flood classes and cleans up', async t => {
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
    { id: 'gis-rs-app-flood', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_FLOOD_REPORT, report)
  })
  ctx = await boot('gis-rs-app-flood-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('flood-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name = 'valencia', output = 'unexpected') => ({
    input: inputs[named[name]].path, output: 'runs/' + output,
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
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown/' + basename(inputs[named.valencia].path) })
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
  const path = join(workspace, inputs[named.valencia].path)
  const held = join(workspace, 'assets/held.json')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../' + basename(path) })
  await refuse('wrong format', 'INVALID_REQUEST', { ...request(), input: 'assets/file.tif' })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('valencia', '../../outside'))
  for (const [label, code] of [
    ['product', 'PRODUCT_MISMATCH'], ['crs', 'CRS_MISMATCH'], ['event', 'PRODUCT_MISMATCH'],
    ['notation', 'CLASS_MISMATCH'], ['geometry', 'GEOMETRY_FORMAT'], ['area', 'AREA_FORMAT'], ['hash', 'INPUT_CHANGED'],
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
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('valencia', 'cancelled'), current, abort.signal)
    await watch
    assert(worker && abort.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid, 'status'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-flood-')))

  async function verify(source, output) {
    const args = request(source, output)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.activation, 'EMSR773')
    assert.equal(value.aoi, 'AOI01')
    assert.equal(value.product, 'DEL_PRODUCT')
    assert.equal(value.version, 'v1')
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/cems-flood-area-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.deepEqual(receipt.input.acquisitions, inputs[named[source]].acquisitions)
    assert.deepEqual(read(join(workspace, args.output, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['flood-features.json', 'summary.json'])
    for (const [file, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, file))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const features = read(join(workspace, value.featuresRef))
    assert.equal(features.sourceCrs, 'OGC:CRS84')
    assert.equal(features.features.length, value.featureCount)
    return { value, features: features.features }
  }
  const { value, features } = await verify('valencia', 'valencia')
  assert.equal(value.status, 'PARTIAL_GEOMETRY_QC')
  assert.equal(value.featureCount, oracle.featureCount)
  assert.equal(value.invalidGeometryCount, oracle.invalidIndexes.length)
  assert.deepEqual(features.filter(row => row.geometryAreaHa === null).map(row => row.featureIndex), oracle.invalidIndexes)
  assert.equal(value.floodedAreaHa, oracle.classes['Flooded area'].area)
  assert.equal(value.floodTraceAreaHa, oracle.classes['Flood trace'].area)
  assert.equal(value.classes[0].featureCount, oracle.classes['Flooded area'].features)
  assert.equal(value.classes[1].featureCount, oracle.classes['Flood trace'].features)
  assert(value.classes.every(row => row.validGeometryAreaHa > 0))
  report.checks.valencia = value
  const empty = await verify('empty', 'empty')
  assert.equal(empty.value.featureCount, 0)
  assert.equal(empty.value.status, 'NO_FEATURES')
  assert.equal(empty.value.floodedAreaHa, 0)
  assert.equal(empty.value.floodTraceAreaHa, 0)
  assert(empty.value.classes.every(row => row.validGeometryAreaHa === null))
  const published = readFileSync(join(runs, 'valencia', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('valencia', 'valencia'))
  assert(readFileSync(join(runs, 'valencia', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['empty', 'valencia'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-flood-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
