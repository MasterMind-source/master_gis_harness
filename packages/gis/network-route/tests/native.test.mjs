import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-network-route'
const tool = 'network.route'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = buffer => createHash('sha256').update(buffer).digest('hex')
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')

test('packed static routes run in native DSH with only the route plugin loaded', async t => {
  const o = json('requests.json')
  const workspace = resolve('workspace')
  const outside = resolve('outside')
  const runs = join(workspace, 'runs')
  const report = { status: 'FAIL', package: import.meta.resolve(pkg), network: Object.keys(networkInterfaces()), cases: {}, refusals: [] }
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ROUTE_HOST_REPORT, report)
  })
  assert.deepEqual(report.network, ['lo'])
  mkdirSync(outside)
  const assetHashes = () => Object.fromEntries(Object.keys(o.references).flatMap(name => ['manifest.json', 'graph.gpkg', 'qc.json'].map(file => {
    const ref = 'assets/' + name + '/' + file
    return [ref, sha(readFileSync(join(workspace, ref)))]
  })))
  report.inputBefore = assetHashes()
  symlinkSync(join(workspace, 'assets/control'), join(workspace, 'assets/alias'))
  const config = { workspaceRoot: workspace, runtimeRoot: process.env.GIS_ROUTE_RUNTIME }
  const entries = [
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'gis-network-route', name: pkg, required: true, config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  ctx = await boot('gis-network-route-fixture', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  report.nativeEntries = [...ctx.loader.entries()].map(entry => entry.options.name)
  report.schemas = ctx.tools.schemas().map(item => item.name)
  assert.deepEqual(report.schemas, [tool])

  const agent = (id, cwd) => {
    const session = ctx.sessions.create(id, { meta: { cwd } })
    return { id: session.id, session, ctx }
  }
  const current = agent('route-fixture', workspace)
  const wrongScope = agent('outside-fixture', outside)
  const readOnly = agent('readonly-fixture', workspace)
  readOnly.session.append('sandbox/mode', { mode: 'read-only' })
  const request = (graph, outputName = 'refused', origin, destination) => {
    const osm = graph.startsWith('osm-')
    return {
      ...o.references[graph], outputName, origin: { nodeId: origin ?? (osm ? o.osm_origin : o.control_origin) },
      destination: { nodeId: destination ?? (osm ? o.osm_destination : o.control_destination) },
      objective: { metric: osm ? 'length' : 'time', unit: osm ? 'm' : 's',
        weightField: osm ? 'length_m' : 'cost', turnPolicy: 'REJECT_IF_PRESENT' },
      limits: { maxVisitedNodes: 10000, timeoutMs: 8000 },
    }
  }
  let seq = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const reply = await ctx.tools.execute({ agent: who, signal, calls: [
      { type: 'tool-call', id: 'route-' + (++seq), name: tool, arguments: JSON.stringify(args) },
    ] })
    assert.equal(reply.results.length, 1)
    return reply.results[0].result
  }
  async function refuse(label, code, args, who = current) {
    const result = await call(args, who)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.equal(result.value, undefined)
    assert.match(JSON.stringify(result.content), new RegExp(code))
    report.refusals.push({ label, code })
  }
  async function solve(args, expectedCost, sources) {
    const answer = await call(args)
    assert.equal(answer.isError, false, JSON.stringify(answer))
    const { value } = answer
    assert.equal(value.status, 'SUCCEEDED')
    assert.equal(value.scientific_validation, 'UNVERIFIED')
    assert.equal(value.unit, args.objective.unit)
    const path = json(join(workspace, value.route_ref))
    const receipt = json(join(workspace, value.receipt_ref))
    assert.equal(receipt.call_id, value.call_id)
    assert.equal(receipt.session_id, current.id)
    assert.equal(receipt.graph_id, value.graph_id)
    assert.equal(receipt.backend.version, '3.6.1')
    assert.equal(receipt.inputs.manifest.sha256, args.graphManifestSha256)
    assert.equal(receipt.execution.exit_code, 0)
    assert.deepEqual(readdirSync(join(runs, args.outputName)).sort(), ['qc.json', 'receipt.json', 'route.json'])
    for (const [name, metadata] of Object.entries(receipt.outputs)) {
      const bytes = readFileSync(join(runs, args.outputName, name))
      assert.equal(sha(bytes), metadata.sha256)
      assert.equal(bytes.length, metadata.bytes)
    }
    assert.equal(path.node_ids[0], args.origin.nodeId)
    assert.equal(path.node_ids.at(-1), args.destination.nodeId)
    assert.equal(path.total_cost, value.total_cost)
    if (expectedCost !== undefined) assert(Math.abs(value.total_cost - expectedCost) < 1e-12)
    if (sources) assert.deepEqual(path.arcs.map(arc => arc.source_id), sources)
    report.cases[args.outputName] = value
  }

  const control = request('control', 'control')
  await refuse('missing runs directory', 'PATH_DENIED', control)
  symlinkSync(outside, runs)
  try { await refuse('linked runs directory', 'PATH_DENIED', control) } finally { unlinkSync(runs) }
  assert.deepEqual(readdirSync(outside), [])
  mkdirSync(runs)
  await solve(control, 2, ['in', 'north'])
  await solve(request('control', 'zero', o.control_origin, o.control_origin), 0, [])
  await solve(request('control', 'reverse', o.control_via, o.control_origin), 1.1661903789690602, ['in_parallel'])
  await solve(request('osm-static', 'osm-static'))

  for (const [kind, code] of Object.entries({
    'osm-unknown': 'TURN_RULES_UNKNOWN', 'turn-restricted': 'TURN_BACKEND_UNAVAILABLE',
    'turn-table': 'TURN_BACKEND_UNAVAILABLE', negative: 'NEGATIVE_WEIGHT', 'nan-cost': 'COST_INVALID',
    'bad-hash': 'GRAPH_HASH_MISMATCH', 'broken-map': 'GRAPH_QC_FAILED', 'bad-qc': 'GRAPH_QC_FAILED',
  })) await refuse(kind, code, request(kind))
  await refuse('disconnected graph', 'NO_PATH', request('control', 'refused', o.control_origin, o.island))
  await refuse('different levels', 'NO_PATH', request('control', 'refused', o.control_via, o.wrong_level))
  await refuse('directed no path', 'NO_PATH', request('control', 'refused', o.control_via, o.oneway_origin))
  await refuse('unknown endpoint', 'ENDPOINT_UNKNOWN', request('control', 'refused', 'disallowed-node'))
  await refuse('wrong objective', 'UNIT_MISMATCH', { ...request('control'), objective: request('osm-static').objective })
  await refuse('graph node budget', 'LIMIT_EXCEEDED', { ...request('control'), limits: { maxVisitedNodes: 1, timeoutMs: 8000 } })
  await refuse('occupied target', 'OUTPUT_CONFLICT', control)
  await refuse('other Session workspace', 'PATH_DENIED', request('control'), wrongScope)
  await refuse('read-only Session', 'PATH_DENIED', request('control'), readOnly)
  for (const graphManifest of ['assets/alias/manifest.json', 'assets/../assets/control/manifest.json', 'https://invalid/manifest.json']) {
    await refuse(graphManifest, 'PATH_DENIED', { ...request('control'), graphManifest })
  }
  await refuse('mismatched manifest digest', 'GRAPH_HASH_MISMATCH', { ...request('control'), graphManifestSha256: '0'.repeat(64) })
  await refuse('output traversal', 'INVALID_SCHEMA', { ...request('control'), outputName: '../bad' })
  await refuse('unimplemented waypoint', 'INVALID_SCHEMA', { ...request('control'), waypoints: [o.control_via] })

  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const controller = new AbortController()
  let exited, timer
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exited = handle.waitForExit()
      timer = setTimeout(() => controller.abort(), 20)
    }
    return handle
  }
  try {
    const result = await call(request('osm-static', 'cancelled'), current, controller.signal)
    assert.equal(controller.signal.aborted, true)
    assert.equal(result.isError, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.content), /CANCELLED|aborted/i)
    assert(exited && await exited)
    report.cancelledWorkerExited = true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn = spawn
  }
  ctx.subprocess.spawn = spec => {
    if (spec.argv[0] === '/usr/bin/mv') mkdirSync(join(runs, 'raced'))
    return spawn(spec)
  }
  try { await refuse('publication race', 'OUTPUT_CONFLICT', request('control', 'raced')) }
  finally { ctx.subprocess.spawn = spawn }
  assert.deepEqual(readdirSync(join(runs, 'raced')), [])

  const late = new AbortController()
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/mv') late.abort()
    return handle
  }
  try {
    const result = await call(request('control', 'late-cancel'), current, late.signal)
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), /OUTPUT_COMMITTED.*runs\/late-cancel\/receipt.json/)
    const receipt = json(join(runs, 'late-cancel', 'receipt.json'))
    assert.equal(receipt.execution.state, 'completed')
    for (const [name, metadata] of Object.entries(receipt.outputs)) {
      assert.equal(sha(readFileSync(join(runs, 'late-cancel', name))), metadata.sha256)
    }
    report.lateCancellationReceipt = 'runs/late-cancel/receipt.json'
  } finally { ctx.subprocess.spawn = spawn }
  await refuse('late cancellation retained the output', 'OUTPUT_CONFLICT', request('control', 'late-cancel'))
  await solve(request('control', 'retry'), 2, ['in', 'north'])
  assert.deepEqual(readdirSync(runs).sort(), ['control', 'late-cancel', 'osm-static', 'raced', 'retry', 'reverse', 'zero'])
  assert(!readdirSync(tmpdir()).some(name => name.startsWith('gis-network-route-')))
  report.inputAfter = assetHashes()
  assert.deepEqual(report.inputBefore, report.inputAfter)
  report.clean = true
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  report.unloaded = true
  report.status = 'PASS'
})
