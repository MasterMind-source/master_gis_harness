import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

const name = '@deepseek-ai/dsh-gis-ext-otb'
const tool = 'gis_ext_otb.run'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const workspace = resolve('workspace')
const outside = resolve('outside')
const runs = join(workspace, 'runs')
const grid = { crs: 'EPSG:26918', west: 168000, south: 3963200, east: 168960, north: 3964160, rows: 96, cols: 96, cellSize: 10 }
const request = { applicationId: 'EdgeExtraction', input: 'usgs.tif', memoryMb: 32,
  nodataPolicy: 'STRICT_VALID_NEIGHBOURHOOD', outputDir: 'usgs' }

function findModule(cwd) {
  const job = statSync(cwd)
  for (const pid of readdirSync('/proc').filter(entry => /^[0-9]+$/u.test(entry))) {
    try {
      if (readFileSync('/proc/' + pid + '/comm', 'utf8').trim() !== 'otbApplicationL') continue
      const bound = statSync('/proc/' + pid + '/root/job')
      if (bound.dev === job.dev && bound.ino === job.ino) return pid
    } catch (error) {
      // Unrelated processes may exit or belong to a different namespace.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
    }
  }
}

test('the published Orfeo ToolBox Sobel filter runs in a standalone native Session', async t => {
  const ctx = new Context()
  const report = { status: 'FAIL', module: import.meta.resolve(name), checks: [], refusals: [] }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_OTB_HOST_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
  mkdirSync(workspace)
  mkdirSync(runs)
  mkdirSync(outside)
  const original = process.env.GIS_OTB_FIXTURE
  const originalSha = '5b0b40ba345ebd294064635b63d6db087f6080056bd14a13143c63a2ef09c930'
  assert.equal(sha(readFileSync(original)), originalSha)
  copyFileSync(original, join(workspace, 'usgs.tif'))
  chmodSync(join(workspace, 'usgs.tif'), 0o444)
  execFileSync('/usr/bin/python3', ['-I', '-B', './fixtures.py', workspace])
  copyFileSync(join(workspace, 'control.tif'), join(outside, 'foreign.tif'))
  linkSync(join(outside, 'foreign.tif'), join(workspace, 'hardlink.tif'))
  symlinkSync(join(outside, 'foreign.tif'), join(workspace, 'alias.tif'))
  symlinkSync(outside, join(workspace, 'linked-dir'))
  copyFileSync(join(workspace, 'control.tif'), join(workspace, 'modified.tif'))
  writeFileSync(join(workspace, 'oversize.tif'), Buffer.alloc(100_001))
  const datasets = [
    { path: 'usgs.tif', sha256: originalSha, source: 'USGS 3DEP, The National Map. Raleigh, North Carolina.' },
    ...['control.tif', 'wrong-crs.tif', 'rotated.tif', 'wrong-type.tif', 'empty.tif', 'large.tif', 'cell-limit.tif', 'hardlink.tif',
      'alias.tif', 'linked-dir/foreign.tif', 'modified.tif', 'oversize.tif'].map(path => ({
      path, source: 'Project-authored test control',
      sha256: path === 'modified.tif' ? originalSha : sha(readFileSync(join(workspace, path))),
    })),
  ]
  const backendRoot = process.env.GIS_OTB_RUNTIME
  const config = { workspaceRoot: workspace, datasets, backendRoot, maxInputBytes: 100_000, maxCells: 262_144 }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-ext-otb', name, config },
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
  report.schemas = ctx.tools.schemas()
  report.nativeEntries = entries.map(entry => entry.name)
  assert.deepEqual(report.schemas.map(item => item.name), [tool])

  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('otb-fixture', workspace)
  const foreign = agent('otb-foreign', outside)
  const readOnly = agent('otb-readonly', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const { results } = await ctx.tools.execute({
      agent: who, signal, calls: [{ type: 'tool-call', id: 'otb-' + (++seq), name: tool, arguments: JSON.stringify(args) }],
    })
    assert.equal(results.length, 1)
    return results[0].result
  }
  async function refuse(code, args, who = current) {
    const result = await call(args, who)
    assert.equal(result.isError, true)
    assert.equal(result.value, undefined)
    const content = JSON.stringify(result.content)
    assert.match(content, new RegExp(code))
    assert(!content.includes(workspace) && !content.includes(tmpdir()))
    report.refusals.push({ input: args.input, output: args.outputDir, content })
  }
  async function accept(args) {
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const value = result.value
    assert.equal(value.qc, 'PASS')
    assert.equal(value.scientificValidation, 'UNVERIFIED')
    assert.equal(value.memoryMb, args.memoryMb)
    assert.equal(value.nodataPolicy, 'STRICT_VALID_NEIGHBOURHOOD')
    const folder = join(runs, args.outputDir)
    assert.equal(sha(readFileSync(join(workspace, value.output))), value.outputSha256)
    assert.equal(sha(readFileSync(join(workspace, value.receipt))), value.receiptSha256)
    const receipt = json(join(workspace, value.receipt))
    assert.equal(receipt.sessionId, current.id)
    assert.equal(receipt.callId, value.callId)
    assert.equal(receipt.backend.version, '10.0.0')
    assert.equal(receipt.backend.productFamily, 'orfeo-toolbox')
    assert.equal(receipt.backend.adapterGdal, '3.11.5')
    assert.equal(receipt.execution.processExitConfirmed, true)
    assert(receipt.execution.peakBackendRssKiB > 0)
    assert.equal(receipt.model, null)
    assert.equal(receipt.artifact.sha256, value.outputSha256)
    assert.deepEqual(readdirSync(folder).sort(), ['filtered.tif', 'receipt.json'])
    return { value, receipt }
  }

  report.usgs = await accept(request)
  assert.equal(report.usgs.value.validCells, 8836)
  assert.equal(report.usgs.value.sourceValidCells, 9216)
  assert.deepEqual(report.usgs.value.grid, grid)
  assert.equal(report.usgs.receipt.input.sha256, originalSha)
  assert.equal(report.usgs.value.valueUnit, 'UNKNOWN')
  const control = { ...request, input: 'control.tif', outputDir: 'control' }
  report.control = await accept(control)
  assert.equal(report.control.value.sourceValidCells, 120)
  assert.equal(report.control.value.validCells, 72)
  assert.equal(report.control.value.valueUnit, 'm')
  report.ram64 = await accept({ ...request, memoryMb: 64, outputDir: 'ram64' })
  assert.equal(report.usgs.value.outputSha256, report.ram64.value.outputSha256)
  report.checks.push('real grid at both streaming budgets and impulse/strict-NoData control')

  for (const [input, code] of [
    ['wrong-crs.tif', 'FORMAT_UNSUPPORTED'], ['rotated.tif', 'FORMAT_UNSUPPORTED'], ['wrong-type.tif', 'FORMAT_UNSUPPORTED'],
    ['empty.tif', 'FORMAT_UNSUPPORTED'], ['modified.tif', 'INPUT_CHANGED'], ['oversize.tif', 'BUDGET_EXCEEDED'],
    ['cell-limit.tif', 'BUDGET_EXCEEDED'], ['hardlink.tif', 'PATH_DENIED'], ['alias.tif', 'PATH_DENIED'],
    ['linked-dir/foreign.tif', 'PATH_DENIED'], ['unregistered.tif', 'PATH_DENIED'],
    ['../bad.tif', 'INVALID_ARGUMENT'], ['/tmp/bad.tif', 'INVALID_ARGUMENT'],
    ['https://example.invalid/bad.tif', 'INVALID_ARGUMENT'],
  ]) await refuse(code, { ...control, input, outputDir: 'refused' })
  await refuse('EdgeExtraction', { ...request, applicationId: 'Smoothing', outputDir: 'module' })
  await refuse('STRICT_VALID_NEIGHBOURHOOD', { ...request, nodataPolicy: 'ignore', outputDir: 'policy' })
  await refuse('INVALID_ARGUMENT', { ...request, extraArgs: ['--run=Other'], outputDir: 'parameters' })
  await refuse('memoryMb', { ...request, memoryMb: 0, outputDir: 'ram0' })
  await refuse('memoryMb', { ...request, memoryMb: 128, outputDir: 'ram128' })
  await refuse('INVALID_ARGUMENT', { ...request, outputDir: '../outside' })
  await refuse('PATH_DENIED', { ...request, outputDir: 'foreign' }, foreign)
  await refuse('PATH_DENIED', { ...request, outputDir: 'read-only' }, readOnly)
  await refuse('OUTPUT_EXISTS', request)
  report.checks.push('closed application and memory values, path and hash guards, raster policy, resource and scope denials')

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited, observer, observedPid
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv.includes('/job/filtered.tif')) {
      exited = handle.waitForExit()
      observer = (async () => {
        for (let i = 0; i < 600; i++) {
          observedPid = findModule(spec.cwd)
          if (observedPid) {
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
    const result = await call({ ...request, input: 'large.tif', memoryMb: 64, outputDir: 'cancelled' }, current, controller.signal)
    await observer
    assert(observedPid, 'saw the live Orfeo ToolBox CLI process')
    assert(result.isError && exited && await exited)
    assert(!existsSync('/proc/' + observedPid) && !existsSync(join(runs, 'cancelled')))
  } finally {
    ctx.subprocess.spawn = spawn
  }
  report.cancellation = { moduleObserved: true, processExitConfirmed: true, outputAbsent: true }
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try { await refuse('OUTPUT_EXISTS', { ...request, outputDir: 'raced' }) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])
  await accept({ ...request, outputDir: 'retry' })
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'raced', 'ram64', 'retry', 'usgs'])
  assert(!readdirSync(tmpdir()).some(entry => entry.startsWith('gis-ext-otb-')))
  assert.equal(sha(readFileSync(original)), originalSha)
  assert.equal(sha(readFileSync(join(workspace, 'usgs.tif'))), originalSha)
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.push('actual module cancellation and reaping, no publication on cancellation, no replacement, successful retry and disposal')
  const wrongRuntime = resolve('wrong-runtime')
  mkdirSync(wrongRuntime, { recursive: true })
  writeFileSync(join(wrongRuntime, 'unapproved'), 'unexpected')
  await assert.rejects(async () => {
    const mismatched = await ctx.plugin(await import(name), { ...config, backendRoot: wrongRuntime })
    try { await mismatched.await() }
    finally { await mismatched.dispose() }
  }, /BACKEND_UNAVAILABLE/)
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.push('unapproved runtime files prevent registration')
  report.status = 'PASS'
})
