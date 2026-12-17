import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-3d-analysis'
const tool = 'three_d.analyze'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = data => createHash('sha256').update(data).digest('hex')
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')

test('release package measures registered points with real DSH and SFCGAL', async t => {
  const report = { status: 'FAIL', package: import.meta.resolve(pkg), network: Object.keys(networkInterfaces()), cases: {}, refusals: [] }
  assert.deepEqual(report.network, ['lo'])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ANALYSIS_HOST_REPORT, report)
  })
  const oracle = json('oracle.json')
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const runs = join(workspace, 'runs')
  const asset = id => oracle.assets.find(item => item.id === id)
  const digestInputs = () => Object.fromEntries(oracle.assets.map(item => [item.id, sha(readFileSync(join(workspace, item.path)))]))
  report.inputBefore = digestInputs()
  mkdirSync(outside)
  const origin = asset('zero')
  symlinkSync(join(workspace, origin.path), join(workspace, 'alias.wkt'))
  copyFileSync(join(workspace, origin.path), join(workspace, 'linked-source.wkt'))
  linkSync(join(workspace, 'linked-source.wkt'), join(workspace, 'linked.wkt'))
  const datasets = [...oracle.assets,
    { ...origin, id: 'alias', path: 'alias.wkt' },
    { ...origin, id: 'linked', path: 'linked.wkt' },
  ]
  const config = { workspaceRoot: workspace, runtimeRoot: process.env.GIS_ANALYSIS_RUNTIME, runtimeProfile: process.env.GIS_ANALYSIS_PROFILE ?? 'fedora43', frames: oracle.frames, datasets }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-3d-analysis', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  ctx = await boot('gis-3d-analysis-fixture', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  report.nativeEntries = [...ctx.loader.entries()].map(entry => entry.options.name)
  report.schemas = ctx.tools.schemas().map(item => item.name)
  assert.deepEqual(report.schemas, [tool])

  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('point-fixture', workspace)
  const wrongScope = agent('outside-fixture', outside)
  const readOnly = agent('readonly-fixture', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const ref = id => {
    const entry = datasets.find(item => item.id === id)
    return { dataset_ref: id, revision: entry.revision, object_ids: [entry.objectId] }
  }
  const request = (a, b, name = 'refused') => ({
    schema_version: '1', operation: 'distance_3d', model_a: ref(a), model_b: ref(b), tolerance_m: 1e-9, output_dir: name,
  })
  const analytic = request('zero', 'thirteen', 'analytic')
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'point-' + (++seq), name: tool, arguments: JSON.stringify(args) },
    ] })
    assert.equal(reply.results.length, 1)
    return reply.results[0].result
  }
  async function refuse(label, code, args, who = current) {
    const result = await call(args, who)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    assert.match(JSON.stringify(result.content), code)
    report.refusals.push(label)
  }
  async function measure(args, expected) {
    const answer = await call(args)
    assert.equal(answer.isError, false, JSON.stringify(answer))
    const { value } = answer
    assert.equal(value.ok, true)
    assert.equal(value.qc.scientific, 'UNVERIFIED')
    if (expected !== undefined) assert.equal(value.result.distance_m, expected)
    const destination = join(workspace, value.output_artifact_ref)
    assert.deepEqual(readdirSync(destination).sort(), ['qc.json', 'receipt.json', 'result.json'])
    const receipt = json(join(workspace, value.receipt_ref))
    assert.equal(receipt.call_id, value.call_id)
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.backend.method, 'sfcgal_geometry_distance_3d')
    assert.deepEqual(receipt.inputs.map(item => item.sha256), [args.model_a.revision, args.model_b.revision])
    assert.equal(json(join(destination, 'result.json')).distance_m, value.result.distance_m)
    for (const [name, digest] of Object.entries(receipt.outputs)) assert.equal(sha(readFileSync(join(destination, name))), digest)
    report.cases[args.output_dir] = { value, inputIds: receipt.inputs.map(item => item.id) }
    return value.result.distance_m
  }

  await refuse('runs missing', /PATH_DENIED/, analytic)
  symlinkSync(outside, runs)
  try { await refuse('runs link', /PATH_DENIED/, analytic) } finally { unlinkSync(runs) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(runs)
  await measure(analytic, 13)
  await measure(request('thirteen', 'zero', 'reverse'), 13)
  await measure(request('zero', 'zero', 'zero'), 0)
  await measure(request('precise-a', 'precise-b', 'near'), 1e-9)
  const original = await measure(request('real-a', 'real-b', 'real'))
  assert(original > 0 && original < 1)
  await measure(request('real-b', 'real-a', 'real-reverse'), original)

  for (const id of ['xy', 'm', 'external', 'nonfinite']) await refuse(id, /UNSUPPORTED_GEOMETRY/, request('zero', id))
  for (const id of ['outside', 'large']) await refuse(id, /BUDGET_EXCEEDED/, request('zero', id))
  for (const id of ['alias', 'linked']) await refuse(id, /PATH_DENIED/, request('zero', id))
  await refuse('frame mismatch', /CRS_MISMATCH/, request('zero', 'wrong-frame'))
  await refuse('other workspace', /PATH_DENIED/, analytic, wrongScope)
  await refuse('read only', /PATH_DENIED/, analytic, readOnly)
  await refuse('unknown asset', /PATH_DENIED/, { ...analytic, model_b: { ...analytic.model_b, dataset_ref: 'missing' } })
  await refuse('bad revision', /INPUT_CHANGED/, { ...analytic, model_b: { ...analytic.model_b, revision: '0'.repeat(64) } })
  await refuse('bad object', /INVALID_ARGUMENT/, { ...analytic, model_b: { ...analytic.model_b, object_ids: ['invented'] } })
  await refuse('extra object', /INVALID_ARGUMENT/, { ...analytic, model_b: { ...analytic.model_b, object_ids: ['thirteen', 'zero'] } })
  await refuse('bad target', /INVALID_ARGUMENT/, { ...analytic, output_dir: '../escape' })
  await refuse('bad tolerance', /INVALID_ARGUMENT/, { ...analytic, tolerance_m: 1 })
  await refuse('occupied target', /OUTPUT_EXISTS/, analytic)
  await refuse('unsupported operation', /distance_3d/, { ...analytic, operation: 'closed_volume' })
  const tamper = join(workspace, asset('tamper').path)
  const originalBytes = readFileSync(tamper)
  unlinkSync(tamper)
  writeFileSync(tamper, 'POINT Z (0 0 0)\n')
  try { await refuse('changed bytes', /INPUT_CHANGED/, request('zero', 'tamper')) }
  finally { writeFileSync(tamper, originalBytes) }

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exited = handle.waitForExit()
      controller.abort()
    }
    return handle
  }
  try {
    const result = await call(request('real-a', 'real-b', 'cancelled'), current, controller.signal)
    assert.equal(result.isError, true)
    assert(exited && await exited)
    report.cancelledWorkerExited = true
  } finally { ctx.subprocess.spawn = spawn }
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try { await refuse('publication race', /OUTPUT_EXISTS/, request('zero', 'thirteen', 'raced')) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])
  await measure(request('real-a', 'real-b', 'retry'), original)
  assert(!readdirSync(runs).some(name => name === 'cancelled' || name === 'refused' || name.startsWith('.gis-3d-analysis-')))
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-3d-analysis-')))
  report.inputAfter = digestInputs()
  assert.deepEqual(report.inputBefore, report.inputAfter)

  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.unloaded = true
  await ctx.fiber.dispose()
  ctx = await boot('point-reload', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  assert.deepEqual(ctx.tools.schemas().map(item => item.name), [tool])
  const after = await call(request('thirteen', 'zero', 'reloaded'), agent('after-reload', workspace))
  assert.equal(after.value.result.distance_m, 13)
  report.reloaded = true
  report.status = 'PASS'
})
