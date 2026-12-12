import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-ext-pdal'
const tool = 'gis_ext_pdal.run'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))

function format0() {
  const data = Buffer.alloc(227 + 54 + 32 + 40)
  data.write('LASF')
  data[24] = 1
  data[25] = 2
  data.writeUInt16LE(227, 94)
  data.writeUInt32LE(313, 96)
  data.writeUInt32LE(1, 100)
  data.writeUInt16LE(20, 105)
  data.writeUInt32LE(2, 107)
  data.writeUInt32LE(2, 111)
  data.write('LASF_Projection', 229)
  data.writeUInt16LE(34735, 245)
  data.writeUInt16LE(32, 247)
  const keys = [1, 1, 0, 3, 1024, 0, 1, 1, 3072, 0, 1, 26918, 3076, 0, 1, 9001]
  keys.forEach((value, i) => data.writeUInt16LE(value, 281 + i * 2))
  const scale = [0.25, 0.125, 0.5]
  const offset = [450000, 3950000, -5]
  const points = [[-2, 20, -3], [7, -4, 5]]
  for (let i = 0; i < 3; i++) {
    data.writeDoubleLE(scale[i], 131 + 8 * i)
    data.writeDoubleLE(offset[i], 155 + 8 * i)
    const decoded = points.map(point => point[i] * scale[i] + offset[i])
    data.writeDoubleLE(Math.max(...decoded), 179 + 16 * i)
    data.writeDoubleLE(Math.min(...decoded), 187 + 16 * i)
    points.forEach((point, p) => data.writeInt32LE(point[i], 313 + 20 * p + 4 * i))
  }
  data[327] = data[347] = 9
  return data
}

const sessionRoot = resolve('workspace')
const outside = resolve('outside')
const runs = join(sessionRoot, 'runs')
const scratchEntries = () => readdirSync(tmpdir()).filter(name => name.startsWith('gis-ext-pdal-'))
const base = { recipeId: 'las_xyz_stats_v1', input: 'usgs.las', output: 'usgs-report' }

function findWorker(cwd) {
  const job = statSync(cwd)
  for (const pid of readdirSync('/proc').filter(entry => /^[0-9]+$/u.test(entry))) {
    try {
      if (readFileSync('/proc/' + pid + '/comm', 'utf8').trim() !== 'pdal') continue
      const bound = statSync('/proc/' + pid + '/root/job')
      if (bound.dev === job.dev && bound.ino === job.ino) return pid
    } catch (error) {
      // Unrelated processes can exit or belong to another user while /proc is scanned.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
    }
  }
}

test('published PDAL adapter uses native Session authorization and writes verified statistics', async t => {
  const ctx = new Context()
  const report = { status: 'FAIL', module: import.meta.resolve(name), checks: [], refusals: {} }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_PDAL_HOST_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
  mkdirSync(sessionRoot)
  mkdirSync(runs)
  mkdirSync(outside)
  const original = readFileSync(process.env.GIS_PDAL_FIXTURE)
  const originalHash = sha(original)
  assert.equal(originalHash, 'b136085d7eb64a409eba03eb40458420bd9ef1bc2ddf9381b9ef0209331f5444')
  const source = join(sessionRoot, 'usgs.las')
  copyFileSync(process.env.GIS_PDAL_FIXTURE, source)
  chmodSync(source, 0o444)
  const datasets = [{ path: 'usgs.las', sha256: originalHash, source: 'USGS and NPS post-Hurricane Sandy survey, tile 18SVE452948' }]
  const control = format0()
  function add(path, data, sha256 = sha(data)) {
    writeFileSync(join(sessionRoot, path), data, { mode: 0o400 })
    datasets.push({ path, sha256, source: 'Project-authored validation control' })
  }
  add('control.las', control)
  add('hash-mismatch.las', control, originalHash)
  const wrongCrs = Buffer.from(control)
  wrongCrs.writeUInt16LE(26917, 303)
  add('wrong-crs.las', wrongCrs)
  const compressed = Buffer.from(control)
  compressed[104] = 128
  add('compressed.las', compressed)
  const extra = Buffer.from(control)
  extra.writeUInt16LE(21, 105)
  add('extra-bytes.las', extra)
  const unknownVlr = Buffer.from(control)
  unknownVlr.writeUInt16LE(42, 245)
  add('unknown-vlr.las', unknownVlr)
  const badCount = Buffer.from(control)
  badCount.writeUInt32LE(3, 107)
  add('truncated.las', badCount)
  const oversized = Buffer.from(control)
  oversized.writeUInt32LE(25_001, 107)
  add('point-limit.las', oversized)
  const badHeader = Buffer.from(control)
  badHeader.writeDoubleLE(Number.NaN, 179)
  add('invalid-bounds.las', badHeader)
  add('byte-limit.las', Buffer.alloc(600_001))
  writeFileSync(join(outside, 'foreign.las'), control)
  symlinkSync(join(outside, 'foreign.las'), join(sessionRoot, 'alias.las'))
  linkSync(join(outside, 'foreign.las'), join(sessionRoot, 'hardlink.las'))
  if (process.platform === 'linux') {
    symlinkSync(outside, join(sessionRoot, 'linked-dir'))
  }
  for (const path of ['alias.las', 'hardlink.las', 'linked-dir/foreign.las']) datasets.push({
    path, sha256: sha(control), source: 'Project-authored path denial control',
  })
  const config = {
    workspaceRoot: sessionRoot, datasets, maxInputBytes: 600_000, maxPoints: 25_000,
    binarySha256: sha(readFileSync('/usr/bin/pdal')),
    librarySha256: sha(readFileSync('/usr/lib64/libpdalcpp.so.19')),
  }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: sessionRoot, mode: 'workspace-write' } },
    { id: 'gis-ext-pdal', name, config },
  ]
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile, JSON.stringify(entries))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(profile).href } })
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry => entry.fiber).map(entry => entry.fiber.await()))
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [name])
  report.nativeEntries = entries.map(entry => entry.name)
  report.schemas = ctx.tools.schemas()
  assert.deepEqual(report.schemas.map(schema => schema.name), [tool])
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('pdal-acceptance', sessionRoot)
  const readOnly = agent('pdal-read-only', sessionRoot)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const foreign = agent('pdal-foreign', outside)
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const { results } = await ctx.tools.execute({
      agent: who, signal, calls: [{ type: 'tool-call', id: 'pdal-' + (++seq), name: tool, arguments: JSON.stringify(args) }],
    })
    assert.equal(results.length, 1)
    return results[0].result
  }
  async function refuse(code, args, who = current, signal) {
    const result = await call(args, who, signal)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    const content = JSON.stringify(result.content)
    assert.match(content, new RegExp(code))
    assert(!content.includes(sessionRoot) && !content.includes(tmpdir()))
    report.refusals[args.input + ':' + args.output] = content
  }
  async function accept(args) {
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.qc, 'PASS')
    assert.equal(value.scientificValidation, 'UNVERIFIED')
    assert.equal(value.crs, 'EPSG:26918')
    const dir = join(runs, args.output)
    assert.equal(value.receipt, 'runs/' + args.output + '/receipt.json')
    const receiptPath = join(dir, 'receipt.json')
    assert.equal(sha(readFileSync(receiptPath)), value.receiptSha256)
    const receipt = json(receiptPath)
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, value.callId)
    assert.equal(receipt.backend.version, '2.9.3')
    assert.equal(receipt.backend.stream, true)
    assert.equal(receipt.execution.processExitConfirmed, true)
    assert.equal(sha(readFileSync(join(dir, receipt.artifact.path))), receipt.artifact.sha256)
    assert.deepEqual(json(join(dir, 'statistics.json')).statistics, value.statistics)
    assert.deepEqual(readdirSync(dir).sort(), ['receipt.json', 'statistics.json'])
    return { value, receipt }
  }

  report.usgs = await accept(base)
  assert.equal(report.usgs.value.pointCount, 20828)
  assert.equal(report.usgs.value.verticalUnit, 'm')
  assert.equal(report.usgs.receipt.input.sha256, originalHash)
  const small = await accept({ ...base, input: 'control.las', output: 'control-report' })
  assert.deepEqual(small.value.statistics, {
    X: { count: 2, min: 449999.5, max: 450001.75, mean: 450000.625 },
    Y: { count: 2, min: 3949999.5, max: 3950002.5, mean: 3950001 },
    Z: { count: 2, min: -6.5, max: -2.5, mean: -4.5 },
  })
  assert.equal(small.value.verticalUnit, 'UNKNOWN')
  report.format0 = small
  report.checks.push('read-only USGS original format 1 and scaled/offset numeric control format 0')

  for (const [input, code] of [
    ['hash-mismatch.las', 'INPUT_CHANGED'], ['wrong-crs.las', 'CRS_REQUIRED'],
    ['compressed.las', 'FORMAT_UNSUPPORTED'], ['extra-bytes.las', 'FORMAT_UNSUPPORTED'],
    ['unknown-vlr.las', 'FORMAT_UNSUPPORTED'], ['truncated.las', 'FORMAT_UNSUPPORTED'],
    ['invalid-bounds.las', 'FORMAT_UNSUPPORTED'], ['alias.las', 'PATH_DENIED'],
    ['hardlink.las', 'PATH_DENIED'], ['linked-dir/foreign.las', 'PATH_DENIED'],
    ['unregistered.las', 'PATH_DENIED'], ['point-limit.las', 'BUDGET_EXCEEDED'],
    ['byte-limit.las', 'BUDGET_EXCEEDED'], ['../foreign.las', 'INVALID_ARGUMENT'],
    ['/tmp/foreign.las', 'INVALID_ARGUMENT'], ['https://example.invalid/cloud.las', 'INVALID_ARGUMENT'],
    ['compressed.laz', 'INVALID_ARGUMENT'],
  ]) await refuse(code, { ...base, input, output: 'refused' })
  await refuse('PATH_DENIED', { ...base, output: 'read-only' }, readOnly)
  await refuse('PATH_DENIED', { ...base, output: 'foreign' }, foreign)
  await refuse('INVALID_ARGUMENT', { ...base, output: '../foreign' })
  await refuse('INVALID_ARGUMENT', { ...base, pipeline: [], output: 'raw-pipeline' })
  await refuse('OUTPUT_EXISTS', base)
  report.checks.push('native errors for request, permission, source identity, format, CRS, resource limits and overwrite')

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited, watcher, cancelledPid
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv.includes('--stream')) {
      exited = handle.waitForExit()
      watcher = (async () => {
        for (let i = 0; i < 150; i++) {
          cancelledPid = findWorker(spec.cwd)
          if (cancelledPid) {
            controller.abort()
            return
          }
          await setTimeout(2)
        }
      })()
    }
    return handle
  }
  try {
    const result = await call({ ...base, output: 'cancelled' }, current, controller.signal)
    await watcher
    assert(cancelledPid, 'observed the actual PDAL process before cancellation')
    assert(result.isError && exited && await exited)
    assert(!existsSync('/proc/' + cancelledPid), 'PDAL process exited and was reaped')
    assert(!existsSync(join(runs, 'cancelled')))
  } finally {
    ctx.subprocess.spawn = spawn
  }
  report.cancellation = { workerObserved: true, processExitConfirmed: true, outputAbsent: true }
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try {
    await refuse('OUTPUT_EXISTS', { ...base, output: 'raced' })
  } finally {
    ctx.subprocess.spawn = spawn
  }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])
  const retry = await accept({ ...base, output: 'retry' })
  assert.deepEqual(retry.value.statistics, report.usgs.value.statistics)
  assert.deepEqual(readdirSync(runs).sort(), ['control-report', 'raced', 'retry', 'usgs-report'])
  assert.deepEqual(scratchEntries(), [])
  assert.equal(sha(readFileSync(source)), originalHash)
  assert.equal(sha(readFileSync(process.env.GIS_PDAL_FIXTURE)), originalHash)
  report.checks.push('observed live PDAL cancellation, confirmed range exit, retry and race-safe output; no staging remains')
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.push('plugin disposal unregisters the only GIS tool')
  report.status = 'PASS'
})
