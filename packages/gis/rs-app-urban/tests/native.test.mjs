/** Exercise the packed GHSL tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-urban'
const tool = 'urban.ghsl.built_surface'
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

test('packed GHSL tool registers, summarizes native tile windows and cleans up', async t => {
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
    { id: 'gis-rs-app-urban', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_URBAN_REPORT, report)
  })
  ctx = await boot('gis-rs-app-urban-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('urban-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (name = 'paris', output = 'unexpected') => ({
    input: oracle[name]?.input ?? inputs[named[name]].path,
    ...(oracle[name]?.window ?? { row: 0, column: 0, width: 8, height: 8 }),
    output: 'runs/' + output,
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
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown/' + basename(oracle.paris.input) })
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
  const path = join(workspace, oracle.paris.input)
  const held = join(workspace, 'assets/held.tif')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../' + basename(path) })
  await refuse('wrong version', 'INVALID_REQUEST', { ...request(), input: oracle.paris.input.replace('V1_0', 'V2_0') })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('paris', '../../outside'))
  await refuse('negative row', 'INVALID_REQUEST', { ...request(), row: -1 })
  await refuse('window budget', 'INVALID_REQUEST', { ...request(), width: 129, height: 128 })
  await refuse('tile boundary', 'WINDOW_OUTSIDE_TILE', { ...request('sf'), column: 799, width: 2 })
  for (const [caseName, code] of [
    ['crs', 'GRID_MISMATCH'], ['transform', 'GRID_MISMATCH'], ['dtype', 'RASTER_ENCODING'],
    ['nodata', 'RASTER_ENCODING'], ['scale', 'RASTER_ENCODING'], ['range', 'VALUE_OUT_OF_RANGE'],
    ['format', 'INPUT_FORMAT'], ['hash', 'INPUT_CHANGED'],
  ]) await refuse(caseName, code, request(caseName))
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
    await refuse('running worker cancellation', 'CANCELLED|aborted', request('paris', 'cancelled'), current, abort.signal)
    await watch
    assert(worker && abort.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid, 'status'), '')
    report.checks.cancelledWorkerExited = true
    report.checks.activeWorker = worker
  } finally {
    ctx.subprocess.spawn = original
  }
  assert.deepEqual(readdirSync(runs), [])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-urban-')))

  for (const name of Object.keys(oracle)) {
    const args = request(name, name)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    const expected = oracle[name]
    assert.equal(value.status, expected.validCells ? 'SUMMARIZED' : 'NO_COVERAGE')
    assert.equal(value.scienceStatus, 'UNVERIFIED')
    assert.equal(value.epoch, 2020)
    assert.equal(value.tile, expected.tile)
    for (const key of ['cellCount', 'validCells', 'missingCells', 'zeroCells', 'windowAreaM2', 'validAreaM2',
      'builtAreaM2', 'builtFractionOfValidArea', 'coverageFraction']) assert.equal(value[key], expected[key], key)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/ghsl-built-surface-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.deepEqual(read(join(runs, name, 'summary.json')), value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['built-surface.json', 'summary.json'])
    for (const [file, identity] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(runs, name, file))
      assert.equal(bytes.length, identity.bytes)
      assert.equal(sha(bytes), identity.sha256)
    }
    const cells = read(join(workspace, value.cellsRef))
    assert.deepEqual(cells.window, expected.window)
    assert.equal(cells.grid.crs, 'ESRI:54009')
    assert.equal(cells.cellOrder, 'ROW_MAJOR_TOP_LEFT')
    assert.equal(sha(JSON.stringify(cells.cells) + '\n'), expected.cellsSha256)
    report.checks[name] = value
  }
  const published = readFileSync(join(runs, 'paris', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('paris', 'paris'))
  assert(readFileSync(join(runs, 'paris', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), Object.keys(oracle).sort())
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-rs-app-urban-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
