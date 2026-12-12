import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-3d-conversion'
const tool = 'three_d.convert'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = data => createHash('sha256').update(data).digest('hex')
const oracle = json('oracle.json')

test('published 3D conversion preserves a Stanford reconstruction and approved anchor metadata', async t => {
  const ctx = new Context()
  const checks = []
  const report = { status: 'FAIL', package: import.meta.resolve(name), checks }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_MODEL_HOST_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const runs = join(workspace, 'runs')
  mkdirSync(outside)
  const asset = id => oracle.assets.find(item => item.id === id)
  const anchor = asset('anchor')
  symlinkSync(join(workspace, anchor.path), join(workspace, 'alias.ply'))
  copyFileSync(join(workspace, anchor.path), join(workspace, 'linked-original.ply'))
  linkSync(join(workspace, 'linked-original.ply'), join(workspace, 'linked.ply'))
  const config = {
    workspaceRoot: workspace, frames: oracle.frames,
    datasets: [...oracle.assets,
      { ...anchor, id: 'alias', path: 'alias.ply' },
      { ...anchor, id: 'linked', path: 'linked.ply' },
    ],
  }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-3d-conversion', name, config },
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
  assert.deepEqual(report.schemas.map(item => item.name), [tool])
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('model-fixture', workspace)
  const outsideAgent = agent('outside-fixture', outside)
  const readOnly = agent('read-only', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (source, output = 'refused') => ({
    schema_version: '1', operation: 'format',
    input: { dataset_ref: source.id, revision: source.revision, source_format: source.format, frame_ref: source.frameRef },
    target_format: source.format === 'ply_triangle' ? 'three_d_model_1' : 'ply_triangle',
    loss_policy: 'reject_loss', max_coordinate_error_m: 0.000001, output_dir: output,
  })
  const base = request(asset('bunny'), 'bunny-model')
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'mesh-' + (++seq), name: tool, arguments: JSON.stringify(args) },
    ] })
    assert.equal(reply.results.length, 1)
    return reply.results[0].result
  }
  async function refuse(code, args, who = current) {
    const result = await call(args, who)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    assert.match(JSON.stringify(result.content), new RegExp(code))
    return result.content
  }
  async function value(args) {
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result))
    const data = result.value
    assert(data)
    assert.equal(data.ok, true)
    assert.equal(data.qc.schema, 'PASS')
    assert.equal(data.qc.geometry_readback, 'PASS')
    assert.equal(data.qc.scientific, 'UNVERIFIED')
    assert(data.qc.coordinate_error_m <= args.max_coordinate_error_m)
    assert.equal(data.loss_summary.dropped, 0)
    const productDir = join(runs, args.output_dir)
    assert.equal(data.artifact_ref, 'runs/' + args.output_dir)
    const receipt = json(join(workspace, data.receipt_ref))
    assert.equal(receipt.call_id, data.call_id)
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.source.revision, args.input.revision)
    assert.equal(receipt.model_revision, data.model_revision)
    assert.equal(sha(readFileSync(join(productDir, 'model.json'))), data.model_revision)
    for (const item of receipt.artifacts) {
      const bytes = readFileSync(join(productDir, item.name))
      assert.equal(item.bytes, bytes.length)
      assert.equal(item.sha256, sha(bytes))
    }
    assert.deepEqual(readdirSync(productDir).sort(), [...receipt.artifacts.map(item => item.name), 'receipt.json'].sort())
    const model = json(join(productDir, 'model.json'))
    assert.deepEqual(model.counts, data.counts)
    assert.equal(model.schema_version, 1)
    assert.equal(model.schema_id, 'three_d_model')
    return { data, model, receipt }
  }

  await refuse('PATH_DENIED', base)
  symlinkSync(outside, runs)
  try { await refuse('PATH_DENIED', base) }
  finally { unlinkSync(runs) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(runs)
  const bunny = await value(base)
  assert.deepEqual(bunny.data.counts, { objects: 1, vertices: 1889, triangles: 3851 })
  assert.equal(bunny.receipt.source.revision, oracle.original.model_sha256)
  assert.equal(bunny.model.frame.frame_kind, 'LOCAL_UNREFERENCED')
  assert.equal(bunny.model.frame.horizontal_crs, null)
  assert.equal(bunny.model.frame.local_to_crs, null)
  assert.equal(bunny.model.frame.vertical_reference.kind, 'UNKNOWN')
  const properties = json(join(runs, 'bunny-model/mapping.json')).attributes
  assert.deepEqual(properties.map(item => [item.name, item.values.length]), [['confidence', 1889], ['intensity', 1889]])
  const anchored = await value(request(anchor, 'anchor-model'))
  assert.equal(anchored.model.frame.horizontal_crs.authority, 'EPSG:32618')
  assert.equal(anchored.model.frame.vertical_reference.kind, 'LOCAL_HEIGHT')
  assert.deepEqual(anchored.model.frame.local_to_crs,
    [[0.001, 0, 0, 500000.125], [0, 0, -0.001, 4500000.25], [0, 0.001, 0, 12.75], [0, 0, 0, 1]])
  checks.push('published package with native services, real scan, declared scalar properties and registered projected anchor')

  const negatives = [
    ['UNSUPPORTED_GEOMETRY', 'quad'], ['UNSUPPORTED_GEOMETRY', 'point-cloud'],
    ['UNSUPPORTED_GEOMETRY', 'index'], ['UNSUPPORTED_GEOMETRY', 'nonfinite'],
    ['RESOURCE_REFERENCE_REJECTED', 'resource'], ['UNSUPPORTED_SCHEMA', 'color'],
    ['UNSUPPORTED_FORMAT', 'wrong-format'], ['CRS_MISMATCH', 'geographic'],
  ]
  for (const [code, id] of negatives) {
    const content = await refuse(code, request(asset(id)))
    if (id === 'resource') report.resource = content
  }
  await refuse('PRECISION_UNSUPPORTED', { ...request(asset('double')), max_coordinate_error_m: 1e-10 })
  const double = await value({ ...request(asset('double'), 'double-model'), max_coordinate_error_m: 0.005 })
  assert(double.data.qc.coordinate_error_m > 1e-10)
  await refuse('PATH_DENIED', { ...base, output_dir: 'refused', input: { ...base.input, dataset_ref: 'alias', revision: anchor.revision, frame_ref: anchor.frameRef } })
  await refuse('PATH_DENIED', { ...base, output_dir: 'refused', input: { ...base.input, dataset_ref: 'linked', revision: anchor.revision, frame_ref: anchor.frameRef } })
  await refuse('PATH_DENIED', base, outsideAgent)
  await refuse('PATH_DENIED', base, readOnly)
  await refuse('INPUT_CHANGED', { ...base, input: { ...base.input, revision: anchor.revision } })
  await refuse('CRS_MISMATCH', { ...base, input: { ...base.input, frame_ref: anchor.frameRef } })
  await refuse('INVALID_ARGUMENT', { ...base, output_dir: '../outside' })
  await refuse('OUTPUT_EXISTS', base)
  checks.push('non-triangles, invalid indices, foreign format and attributes, resource links, precision, CRS and filesystem guards')

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0].endsWith('/bwrap')) {
      exited = handle.waitForExit()
      controller.abort()
    }
    return handle
  }
  try {
    const result = await call({ ...base, output_dir: 'cancelled' }, current, controller.signal)
    assert(result.isError && exited && await exited)
  } finally { ctx.subprocess.spawn = spawn }
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try { await refuse('OUTPUT_EXISTS', { ...base, output_dir: 'raced' }) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])
  assert.equal((await value({ ...base, output_dir: 'retry' })).data.model_revision, bunny.data.model_revision)
  assert(!readdirSync(runs).includes('cancelled') && !readdirSync(runs).includes('refused'))
  assert(readdirSync(runs).every(entry => !entry.startsWith('.gis-3d-conversion-')))
  assert(readdirSync(tmpdir()).every(entry => !entry.startsWith('gis-3d-conversion-')))
  checks.push('real cancellation drains before retry and no occupied directory is replaced')

  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  const modelAsset = (id, original, outcome, directory) => ({
    ...original, id, path: 'runs/' + directory + '/model.json', format: 'three_d_model_1',
    revision: outcome.data.model_revision,
  })
  const bunnyModel = modelAsset('verified-bunny', asset('bunny'), bunny, 'bunny-model')
  const anchorModel = modelAsset('verified-anchor', anchor, anchored, 'anchor-model')
  cpSync(join(runs, 'bunny-model'), join(runs, 'modified-model'), { recursive: true })
  const qcPath = join(runs, 'modified-model/qc.json')
  const originalQc = readFileSync(qcPath)
  writeFileSync(qcPath, Buffer.concat([originalQc, Buffer.from('\n')]))
  const modified = { ...bunnyModel, id: 'modified-bunny', path: 'runs/modified-model/model.json' }
  const rebound = await ctx.plugin(await import(name), { ...config, datasets: [bunnyModel, anchorModel, modified] })
  await rebound.await()
  assert.deepEqual(ctx.tools.schemas().map(item => item.name), [tool])
  const exportBunny = await value(request(bunnyModel, 'bunny-export'))
  const exportAnchor = await value(request(anchorModel, 'anchor-export'))
  assert.equal(exportBunny.data.model_revision, bunny.data.model_revision)
  assert.equal(exportAnchor.data.model_revision, anchored.data.model_revision)
  assert.deepEqual(exportAnchor.model.frame, anchored.model.frame)
  assert(exportBunny.data.limitations.includes('MODEL_SIDECARS_REQUIRED'))
  await refuse('INPUT_CHANGED', request(modified))
  await rebound.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  for (const source of oracle.assets) assert.equal(sha(readFileSync(join(workspace, source.path))), source.revision)
  checks.push('approved package re-registration, exact PLY roundtrip, projection sidecar and detection of modified QC')
  Object.assign(report, { status: 'PASS', nativeEntries: entries.map(entry => entry.name), bunny, anchored, double, exportBunny, exportAnchor })
})
