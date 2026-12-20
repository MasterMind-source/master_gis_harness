/** Exercise the packed Census legend tool through the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-map-statistics'
const tool = 'map.statistics.area_legend'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const { inputs, cases } = read('fixture.json')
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

test('packed Census legend tool classifies both published area fields and cleans up', async t => {
  const hashes = () => Object.fromEntries(inputs.map(asset => [asset.path, sha(readFileSync(join(workspace, asset.path)))]))
  mkdirSync(join(workspace, 'assets', 'changed'))
  writeFileSync(join(workspace, inputs[1].path), 'invalid archive bytes')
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
    { id: 'gis-map-statistics', name: pkg, required: true, config: { workspaceRoot: workspace, inputs } },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_MAP_STATISTICS_REPORT, report)
  })
  ctx = await boot('gis-map-statistics-native', profile, undefined, undefined, pathToFileURL(scope + '/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name), [tool, 'map.statistics.classify', 'map.statistics.chart'])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('legend-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (output = 'unexpected', selection = 'legend') => ({
    input: inputs[0].path, ...cases[selection], output: 'runs/' + output,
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
  await refuse('unapproved file', 'PATH_DENIED', { ...request(), input: 'assets/unknown/' + basename(inputs[0].path) })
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
  const path = join(workspace, inputs[0].path)
  const held = join(workspace, 'assets/held.zip')
  renameSync(path, held)
  symlinkSync(held, path)
  try { await refuse('linked source', 'PATH_DENIED', request()) }
  finally { unlinkSync(path); renameSync(held, path) }
  await refuse('input traversal', 'INVALID_REQUEST', { ...request(), input: 'assets/../' + basename(path) })
  await refuse('wrong format', 'INVALID_REQUEST', { ...request(), input: 'assets/file.tif' })
  await refuse('absolute path', 'INVALID_REQUEST', { ...request(), input: path })
  await refuse('output traversal', 'INVALID_REQUEST', request('../../outside'))
  await refuse('unknown field', 'INVALID_REQUEST|must be one of', { ...request(), field: 'AREA' })
  await refuse('fractional class count', 'INVALID_REQUEST', { ...request(), classCount: 2.5 })
  await refuse('excessive classes', 'INVALID_REQUEST', { ...request(), classCount: 13 })
  await refuse('too few classes', 'INVALID_REQUEST', { ...request(), classCount: 1 })
  await refuse('changed archive', 'INPUT_CHANGED', { ...request(), input: inputs[1].path })
  assert.deepEqual(readdirSync(runs), [])

  const abort = new AbortController()
  const pending = call(request('cancelled'), current, abort.signal)
  const deadline = Date.now() + 5000
  let worker
  while (!worker && Date.now() < deadline) {
    for (const pid of descendants(process.pid)) {
      if (!proc(pid, 'cmdline').split('\0').includes('/app/backend.py')) continue
      const exe = basename(proc(pid, 'exe', readlinkSync))
      const state = proc(pid, 'status').match(/^State:\s+(\S)/mu)?.[1]
      if (exe === 'python3.14' && state && state !== 'Z') {
        worker = { pid: Number(pid), exe, state }
        abort.abort()
        break
      }
    }
    if (!worker) await delay(1)
  }
  const { result: cancelled } = await pending
  assert(worker && abort.signal.aborted)
  assert.equal(cancelled.isError, true)
  assert.match(JSON.stringify(cancelled.content), /CANCELLED|aborted/i)
  assert.equal(cancelled.value, undefined)
  assert.equal(proc(worker.pid, 'status'), '')
  report.checks.cancelledWorkerExited = true
  report.checks.activeWorker = worker
  assert.deepEqual(readdirSync(runs), [])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-map-statistics-')))

  async function verify(label) {
    const args = request(label, label)
    const { result, id } = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    const control = oracle.cases[label]
    assert.equal(value.dataset, 'U.S. Census Bureau 2024 State Gazetteer')
    assert.equal(value.version, '2024')
    assert.equal(value.field, args.field)
    assert.equal(value.unit, 'm2')
    assert.equal(value.scienceStatus, 'NOT_ASSESSED')
    assert.equal(value.recordCount, 52)
    assert.equal(value.areaSumM2, control.total)
    assert.equal(value.requestedClasses, args.classCount)
    assert.equal(value.actualClasses, args.classCount)
    assert.deepEqual(value.classes.map(bin => bin.count), control.counts)
    assert.deepEqual(value.classes.map(bin => bin.areaSumM2), control.sums)
    const { output, ...summary } = value
    assert.deepEqual(read(join(workspace, value.legendRef)), summary)
    const bytes = readFileSync(join(workspace, value.legendRef))
    assert.deepEqual(output, { path: value.legendRef, sha256: sha(bytes), sizeBytes: bytes.length })
    const records = readFileSync(join(workspace, value.tableRef), 'utf8').trimEnd().split('\n')
    assert.equal(records.length, 53)
    assert.deepEqual(records.slice(1).map(line => Number(line.split('\t').at(-1))), control.assignments)
    const receipt = read(join(workspace, value.receiptRef))
    assert.equal(receipt.schema_id, 'gis-harness/census-area-legend-receipt@1.0')
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, id)
    assert.deepEqual(receipt.parameters, args)
    assert.equal(receipt.execution.state, 'completed')
    assert.equal(receipt.execution.exitCode, 0)
    assert.equal(receipt.input.sha256, before[args.input])
    assert.deepEqual(Object.keys(receipt.outputs).sort(), ['assignments.tsv', 'legend.json'])
    for (const [file, info] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(workspace, args.output, file))
      assert.deepEqual(info, { bytes: bytes.length, sha256: sha(bytes) })
    }
    report.checks[label] = value
  }
  await verify('legend')
  await verify('water')
  const published = readFileSync(join(runs, 'legend', 'receipt.json'))
  await refuse('preserve existing result', 'OUTPUT_CONFLICT', request('legend'))
  assert(readFileSync(join(runs, 'legend', 'receipt.json')).equals(published))
  assert.deepEqual(hashes(), before)
  assert.deepEqual(readdirSync(runs).sort(), ['legend', 'water'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-map-statistics-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
