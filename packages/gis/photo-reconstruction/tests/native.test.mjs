/** Verify the published plugin in a native DSH Loader composition. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-photo-reconstruction'
const tool = 'photo.prepare_mvs'
const sha = data => createHash('sha256').update(data).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixtures = read('fixture.json').datasets
const real = fixtures[0]
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed MVS preparation, Session authorization, worker cancellation and disposal', async t => {
  const files = [...real.images, ...Object.values(real.model)]
  const sourceHashes = () => Object.fromEntries(files.map(row => [row.path, sha(readFileSync(join(workspace, row.path)))]))
  const before = sourceHashes()
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  symlinkSync(join(workspace, real.images[0].path), join(workspace, 'assets/linked.jpg'))
  mkdirSync(join(workspace, 'assets/linked-model'))
  symlinkSync(join(workspace, real.model.cameras.path), join(workspace, 'assets/linked-model/cameras.txt'))
  const config = {
    workspaceRoot: workspace, runtimeRoot: process.env.GIS_COLMAP_RUNTIME,
    datasets: [
      ...fixtures,
      { ...real, id: 'changed', model: { ...real.model, cameras: { ...real.model.cameras, sha256: '0'.repeat(64) } } },
      { ...real, id: 'linked-image', images: [{ ...real.images[0], path: 'assets/linked.jpg' }, ...real.images.slice(1)] },
      { ...real, id: 'linked-model', model: { ...real.model, cameras: { ...real.model.cameras, path: 'assets/linked-model/cameras.txt' } } },
    ],
  }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'gis-photo-reconstruction', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_COLMAP_REPORT, report)
  })
  ctx = await boot('gis-photo-reconstruction-native', profile, undefined, undefined, pathToFileURL(scope+'/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(definition => definition.name), [tool])
  report.checks.registration = tool
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('photo-reconstruction-native-session', workspace)
  const outside = agent('outside-session', scope)
  const readOnly = agent('readonly-session', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (dataset_ref, output_name = 'unexpected') => ({ dataset_ref, output_name })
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
  await refuse('unknown dataset', 'PATH_DENIED', request('unknown'))
  await refuse('wrong scope', 'PATH_DENIED', request(real.id), outside)
  await refuse('read-only scope', 'PATH_DENIED', request(real.id), readOnly)
  await refuse('arbitrary arguments', 'INVALID_REQUEST', {...request(real.id), argv: ['mapper']})
  await refuse('output traversal', 'INVALID_REQUEST', request(real.id, '../escape'))
  await refuse('absent runs directory', 'PATH_DENIED', request(real.id))
  const outsideRuns = join(scope, 'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns, runs)
  await refuse('linked output directory', 'PATH_DENIED', request(real.id))
  assert.deepEqual(readdirSync(outsideRuns), [])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('changed input', 'INPUT_CHANGED', request('changed'))
  await refuse('linked photograph', 'PATH_DENIED', request('linked-image'))
  await refuse('linked model', 'PATH_DENIED', request('linked-model'))
  await refuse('oversized camera dimensions', 'LIMIT_EXCEEDED', request('oversize-model'))
  await refuse('nonreciprocal track', 'INVALID_MODEL', request('broken-track'))

  const controller = new AbortController()
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, timer
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = handle.waitForExit()
      timer = setTimeout(() => controller.abort(), 70)
    }
    return handle
  }
  try {
    await refuse('running worker cancellation', 'CANCELLED|aborted', request(real.id, 'cancelled'), current, controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited = true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn = spawn
  }
  assert.deepEqual(readdirSync(runs), [])
  async function verify(dataset, name, points, observations, inputCamera = 'SIMPLE_RADIAL') {
    const { result, id } = await call(request(dataset.id, name))
    assert.equal(result.isError, false, JSON.stringify(result))
    const response = result.value
    assert.equal(response.status, 'SUCCEEDED')
    assert.equal(response.session_id, current.id)
    assert.equal(response.call_id, id)
    assert.equal(response.output_camera_model, 'PINHOLE')
    assert.equal(response.scientific_validation, 'UNVERIFIED')
    assert.equal(response.downstream_dense_validation, 'UNVERIFIED')
    assert.equal(response.image_count, dataset.images.length)
    assert.equal(response.sparse_points, points)
    assert.equal(response.observations, observations)
    assert(response.images.every(row => row.input_camera_model === inputCamera))
    assert(response.images.every(row => row.width <= 1600 && row.height <= 1600))
    assert(existsSync(join(workspace, response.workspace_ref, 'sparse/cameras.txt')))
    const receipt = read(join(workspace, response.receipt_ref))
    assert.deepEqual(read(join(runs, name, 'summary.json')), response)
    assert.equal(receipt.schema_id, 'gis-harness/mvs-preparation-receipt@1.0')
    assert.deepEqual(receipt.inputs.map(row => row.sha256),
      [...dataset.images, ...Object.values(dataset.model)].map(row => row.sha256))
    assert.equal(Object.keys(receipt.outputs).length, dataset.images.length + 6)
    for (const [path, meta] of Object.entries(receipt.outputs)) {
      const data = readFileSync(join(runs, name, path))
      assert.equal(meta.sha256, sha(data))
      assert.equal(meta.bytes, data.length)
    }
    return response
  }
  report.checks.real = await verify(real, 'brighton-prepared', 1089, 2501)
  assert(report.checks.real.images.every(row => row.input_width === 4000 && row.input_height === 2250
    && row.width === 1600 && row.height === 898))
  report.checks.control = await verify(fixtures[1], 'radial-prepared', 5, 15)
  report.checks.pinhole = await verify(fixtures[4], 'pinhole-prepared', 5, 15, 'PINHOLE')
  assert(report.checks.pinhole.images.every(row => row.width === 160 && row.height === 120))
  await refuse('existing result protection', 'OUTPUT_CONFLICT', request(real.id, 'brighton-prepared'))
  assert.deepEqual(readdirSync(runs).sort(), ['brighton-prepared', 'pinhole-prepared', 'radial-prepared'])
  assert.deepEqual(sourceHashes(), before)
  assert(!readdirSync(tmpdir()).some(entry => entry.startsWith('gis-photo-reconstruction-')))
  report.checks.sourceHashes = before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.checks.disposed = true
  report.status = 'PASS'
})
