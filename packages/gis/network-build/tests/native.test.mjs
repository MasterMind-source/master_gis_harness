import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-network-build'
const tool = 'network.build'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const oracle = json('oracle.json')

test('published network.build builds a native graph from real Manhattan roads', async t => {
  const ctx = new Context()
  const checks = []
  const report = { status: 'FAIL', package: import.meta.resolve(name), checks }
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_NETWORK_HOST_REPORT, JSON.stringify(report, null, 2) + '\n')
  })
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const out = join(workspace, 'runs')
  mkdirSync(outside)
  symlinkSync(join(workspace, 'control.gpkg'), join(workspace, 'alias.gpkg'))
  const original = oracle.assets.find(entry => entry.path === 'control.gpkg')
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-network-build', name, config: { workspaceRoot: workspace, backendRoot: process.env.DSH_GIS_NETWORK_BACKEND_DIR,
      datasets: [...oracle.assets, { ...original, path: 'alias.gpkg' }] } },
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
  const loaded = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(loaded.map(entry => entry.options.name), [name])
  report.schemas = ctx.tools.schemas()
  assert.deepEqual(report.schemas.map(entry => entry.name), [tool])
  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const owner = agent('network-fixture', workspace)
  const outsider = agent('outside-fixture', outside)
  const readOnly = agent('read-only', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const length = { metric: 'length', unit: 'm', speedField: null, speedUnit: null, interpolation: 'uniform_per_arc' }
  const time = { ...length, metric: 'time', unit: 's', speedField: 'speed_kmh', speedUnit: 'km/h' }
  const base = {
    input: 'manhattan.gpkg', layer: 'roads', sourceIdField: 'source_id', outputDir: 'real-length',
    topology: { mode: 'PRENODED', snapToleranceM: 0, coordinatePrecisionM: 0.001 },
    levels: { levelField: 'road_level', bridgeField: 'bridge', tunnelField: 'tunnel', valueMap: { '-1': '-1', '0': '0', '1': '1' } },
    direction: { field: 'travel_dir', valueMap: { forward: 'FWD', reverse: 'REV', both: 'BOTH', closed: 'CLOSED' } },
    cost: length,
    turns: { status: 'UNKNOWN', input: null, layer: null, uTurn: 'ALLOW' },
    limits: { maxInputBytes: 20_000_000, maxFeatures: 5000, maxNodes: 10_000, maxArcs: 10_000, timeoutMs: 20_000 },
  }
  const control = { ...base, input: 'control.gpkg', outputDir: 'control-time', cost: time,
    turns: { ...base.turns, status: 'EXPLICIT_NONE_DECLARED' } }
  let id = 0
  async function call(args, who = owner, signal = new AbortController().signal) {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'network-' + (++id), name: tool, arguments: JSON.stringify(args) },
    ] })
    assert.equal(reply.results.length, 1)
    return reply.results[0].result
  }
  async function refuse(code, args, who = owner) {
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
    assert.equal(data.graph.schema_id, 'gis-harness/network-graph')
    assert.equal(data.graph.schema_version, '1.0')
    assert.equal(data.qc.structural, 'PASS')
    assert.equal(data.qc.scientific, 'UNVERIFIED')
    assert.equal(data.receipt.session_id, owner.id)
    const paths = ['graph.gpkg', 'manifest.json', 'qc.json'].map(file => 'runs/' + args.outputDir + '/' + file)
    assert.deepEqual(data.artifacts.map(entry => entry.path).sort(), paths)
    for (const item of data.artifacts) {
      const bytes = readFileSync(join(workspace, item.path))
      assert.equal(bytes.length, item.bytes)
      assert.equal(sha(bytes), item.sha256)
    }
    assert.equal(sha(readFileSync(join(workspace, data.graph.manifest_path))), data.graph.manifest_sha256)
    const manifest = json(join(workspace, data.graph.manifest_path))
    const qc = json(join(out, args.outputDir, 'qc.json'))
    assert(qc.readback)
    assert.equal(manifest.graph_id, data.graph.graph_id)
    assert.equal(manifest.receipt.call_id, data.receipt.call_id)
    assert.equal(manifest.receipt.session_id, data.receipt.session_id)
    assert.equal(manifest.crs.authority, 'EPSG:32618')
    assert.equal(manifest.source.sha256, oracle.files[args.input])
    assert.deepEqual(qc.counts, manifest.counts)
    return { data, manifest, qc }
  }

  await refuse('PATH_DENIED', base)
  symlinkSync(outside, out)
  try { await refuse('PATH_DENIED', base) }
  finally { unlinkSync(out) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(out)
  const real = await value(base)
  const seconds = await value({ ...base, cost: time, outputDir: 'real-time' })
  const repeat = await value({ ...base, outputDir: 'real-repeat', direction: {
    ...base.direction, valueMap: { closed: 'CLOSED', both: 'BOTH', reverse: 'REV', forward: 'FWD' },
  } })
  assert.deepEqual(real.manifest.counts, seconds.manifest.counts)
  assert.equal(real.manifest.source.original_sha256, oracle.original.sha256)
  assert.equal(real.manifest.turn_policy.status, 'UNKNOWN')
  assert(real.data.qc.limitations.includes('TURN_RULES_UNKNOWN'))
  assert.equal(real.qc.source_features, oracle.features)
  assert.notEqual(real.data.graph.graph_id, seconds.data.graph.graph_id)
  assert.equal(real.data.graph.graph_id, repeat.data.graph.graph_id)
  assert.notEqual(real.data.graph.manifest_sha256, repeat.data.graph.manifest_sha256)
  checks.push('registered standalone package and real OSM lengths, static seconds, content identity and Session receipt')

  const fixture = await value(control)
  assert(fixture.qc.parallel_arcs > 0)
  assert.equal(fixture.qc.self_loop_arcs, 1)
  assert.equal(fixture.qc.closed_parts, 1)
  assert(fixture.qc.strong_components > fixture.qc.weak_components)
  const metricSpeed = await value({ ...control, input: 'control_mps.gpkg', outputDir: 'control-mps',
    cost: { ...time, speedUnit: 'm/s' } })
  assert.equal(metricSpeed.manifest.files.graph.sha256, fixture.manifest.files.graph.sha256)
  const unsnapped = await value({ ...control, input: 'near.gpkg', outputDir: 'near-separated',
    topology: { ...base.topology, coordinatePrecisionM: 0.0001 } })
  assert.equal(unsnapped.manifest.counts.weak_components, 2)
  assert.equal(unsnapped.manifest.counts.nodes, 4)
  const invalid = { ...control, outputDir: 'refused' }
  const negative = [
    ['AMBIGUOUS_TOPOLOGY', 'crossing'], ['AMBIGUOUS_TOPOLOGY', 'touch'], ['AMBIGUOUS_TOPOLOGY', 'overlap'],
    ['AMBIGUOUS_TOPOLOGY', 'near'], ['COST_INVALID', 'bad_speed'], ['DIRECTION_UNKNOWN', 'bad_direction'],
    ['LEVEL_UNKNOWN', 'bad_level'], ['INVALID_GEOMETRY', 'duplicate'], ['CRS_UNIT', 'degree'], ['PATH_DENIED', 'alias'],
  ]
  for (const [code, fixture] of negative) {
    const result = await refuse(code, { ...invalid, input: fixture + '.gpkg' })
    if (fixture === 'crossing') report.crossing = result
  }
  await refuse('COST_INVALID', { ...invalid, cost: { ...time, speedUnit: 'm/s' } })
  await refuse('LIMIT_EXCEEDED', { ...invalid, limits: { ...base.limits, maxNodes: 1 } })
  await refuse('LIMIT_EXCEEDED', { ...invalid, limits: { ...base.limits, maxInputBytes: 4096 } })
  await refuse('TURN_MAPPING', { ...invalid, turns: base.turns })
  await refuse('PATH_DENIED', invalid, outsider)
  await refuse('PATH_DENIED', invalid, readOnly)
  await refuse('PATH_DENIED', { ...invalid, input: '/tmp/control.gpkg' })
  await refuse('PATH_DENIED', { ...invalid, sourceIdField: 'speed_kmh' })
  await refuse('SCHEMA_UNSUPPORTED', { ...invalid, outputDir: '../outside' })
  await refuse('OUTPUT_EXISTS', base)
  const sidecar = join(workspace, 'control.gpkg-wal')
  writeFileSync(sidecar, 'active journal')
  try { await refuse('INPUT_CHANGED', invalid) }
  finally { unlinkSync(sidecar) }
  checks.push('geometry and level rules, positive cost, explicit direction and turns, budgets, input and output permissions')

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const cancel = new AbortController()
  let exit
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0].endsWith('/bwrap')) {
      exit = handle.waitForExit()
      cancel.abort()
    }
    return handle
  }
  try {
    const stopped = await call({ ...control, outputDir: 'cancelled' }, owner, cancel.signal)
    assert.equal(stopped.isError, true)
    assert(exit && await exit)
    assert(!readdirSync(out).includes('cancelled'))
  } finally { ctx.subprocess.spawn = spawn }

  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(out, 'raced'))
    return spawn(spec)
  }
  try { await refuse('OUTPUT_EXISTS', { ...control, outputDir: 'raced' }) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(out, 'raced')), [])
  assert.equal((await value({ ...control, outputDir: 'retry' })).data.graph.graph_id, fixture.data.graph.graph_id)
  assert(!readdirSync(out).includes('refused'))
  assert(readdirSync(tmpdir()).every(entry => !entry.startsWith('gis-network-build-')))
  assert(readdirSync(out).every(entry => !entry.startsWith('.gis-network-build-')))
  for (const [filename, hash] of Object.entries(oracle.files)) assert.equal(sha(readFileSync(join(workspace, filename))), hash)
  await loaded[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  checks.push('cancelled child exited, no staging leaked, occupied names and source hashes unchanged, tool unregistered')
  Object.assign(report, { status: 'PASS', nativeEntries: entries.map(entry => entry.name), real, seconds, repeat, fixture })
})
