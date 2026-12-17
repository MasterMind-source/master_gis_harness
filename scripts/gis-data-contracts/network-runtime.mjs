import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { nativeHost, toolCaller } from './native-host.mjs'
import * as NetworkAccess from '../../packages/gis/network-access/lib/index.js'
import * as NetworkBuild from '../../packages/gis/network-build/lib/index.js'
import * as NetworkRoute from '../../packages/gis/network-route/lib/index.js'
import { validateHandoff } from './contracts.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('D04 publishes a directed graph that native routing and access can consume', async t => {
  const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
  const runtimeRoot = resolve(process.env.GIS_NETWORK_RUNTIME)
  const workspaceRoot = await mkdtemp(join(evidenceRoot, 'd04-'))
  await mkdir(join(workspaceRoot, 'runs'))
  await mkdir(join(workspaceRoot, 'assets'))
  execFileSync('/usr/bin/python3', ['-I', '-B', fileURLToPath(new URL('./network-fixture.py', import.meta.url)), workspaceRoot])
  const ctx = await nativeHost(t, workspaceRoot)
  const datasets = await Promise.all(['metric.gpkg', 'geographic.gpkg'].map(async path => ({
    path, layer: 'roads', idField: 'source_id', levelField: 'road_level', directionField: 'travel_dir',
    licenseRef: 'CC0-1.0', acquiredAt: '2026-01-01T00:00:00Z', sourceUrl: 'urn:gis-handoff:synthetic-roads',
    sourceSha256: sha256(await readFile(join(workspaceRoot, path))), turnsStatus: 'EXPLICIT_NONE_DECLARED',
  })))
  await ctx.plugin(NetworkBuild, { workspaceRoot, backendRoot: runtimeRoot, datasets })
  await ctx.plugin(NetworkRoute, { workspaceRoot, runtimeRoot })
  await ctx.plugin(NetworkAccess, { workspaceRoot, runtimeRoot })

  const call = toolCaller(ctx, workspaceRoot, 'network-handoff')

  const build = {
    input: 'metric.gpkg', layer: 'roads', sourceIdField: 'source_id', outputDir: 'graph',
    topology: { mode: 'PRENODED', snapToleranceM: 0, coordinatePrecisionM: 0.001 },
    levels: { levelField: 'road_level', bridgeField: null, tunnelField: null, valueMap: { '0': '0' } },
    direction: { field: 'travel_dir', valueMap: { FWD: 'FWD', REV: 'REV', BOTH: 'BOTH', CLOSED: 'CLOSED' } },
    cost: { metric: 'length', unit: 'm', speedField: null, speedUnit: null, interpolation: 'uniform_per_arc' },
    turns: { status: 'EXPLICIT_NONE_DECLARED', input: null, layer: null, uTurn: 'ALLOW' },
    limits: { maxInputBytes: 2000000, maxFeatures: 50, maxNodes: 100, maxArcs: 100, timeoutMs: 8000 },
  }
  const published = await call('network.build', build)
  await call('network.build', { ...build, input: 'geographic.gpkg', outputDir: 'refused-crs' }, /CRS_UNIT/)
  for (const artifact of published.artifacts) {
    assert.equal(sha256(await readFile(join(workspaceRoot, artifact.path))), artifact.sha256)
  }
  await cp(join(workspaceRoot, 'runs/graph'), join(workspaceRoot, 'assets/graph'), { recursive: true })
  const graphManifest = 'assets/graph/manifest.json'
  const graphManifestSha256 = published.graph.manifest_sha256
  const manifestBytes = await readFile(join(workspaceRoot, graphManifest))
  assert.equal(sha256(manifestBytes), graphManifestSha256)
  const manifest = JSON.parse(manifestBytes)
  const database = new DatabaseSync(join(workspaceRoot, 'assets/graph/graph.gpkg'), { readOnly: true })
  let nodes
  let arcs
  try {
    nodes = database.prepare('SELECT node_id FROM nodes ORDER BY x_m').all().map(row => row.node_id)
    arcs = database.prepare('SELECT u, v, cost FROM arcs').all().map(({ u, v, cost }) => ({ from: u, to: v, cost }))
  } finally {
    database.close()
  }
  assert.equal(nodes.length, 5)
  const [origin, , destination, disconnected] = nodes
  const handoff = {
    schemaVersion: 1, contract: 'D04', crs: manifest.crs.authority, coordinateUnit: manifest.crs.linear_unit,
    graphModel: manifest.graph_model, snapToleranceM: manifest.topology.snap_tolerance_m,
    metric: manifest.cost_model.metric, unit: manifest.cost_model.unit, nodes, arcs, origin, destination,
  }
  validateHandoff(handoff)
  assert.throws(() => validateHandoff({ ...handoff, destination: disconnected }), /UNREACHABLE/)
  const route = {
    graphManifest, graphManifestSha256, outputName: 'route', origin: { nodeId: origin }, destination: { nodeId: destination },
    objective: { metric: 'length', unit: 'm', weightField: 'length_m', turnPolicy: 'REJECT_IF_PRESENT' },
    limits: { maxVisitedNodes: 100, timeoutMs: 8000 },
  }
  await call('network.route', route)
  await call('network.route', { ...route, destination: { nodeId: disconnected }, outputName: 'no-path' }, /NO_PATH/)
  const routeFile = JSON.parse(await readFile(join(workspaceRoot, 'runs/route/route.json')))
  const access = {
    graphManifest, graphManifestSha256, outputName: 'access', facility: { nodeId: routeFile.node_ids[0] }, direction: 'OUTBOUND',
    thresholds: [{ value: routeFile.total_cost, unit: routeFile.unit }], outputMode: { edges: 'NONE', coverage: 'NONE', mergeFacilities: false },
    limits: { maxVisitedNodes: 100, maxOutputNodes: 100, timeoutMs: 8000 },
  }
  await call('network.access', access)
  await call('network.access', { ...access, thresholds: [{ value: 20, unit: 's' }], outputName: 'refused-unit' }, /UNIT_MISMATCH/)
  const accessFile = JSON.parse(await readFile(join(workspaceRoot, 'runs/access/access.json')))
  assert.equal(routeFile.graph_id, manifest.graph_id)
  assert.equal(routeFile.node_ids.at(-1), destination)
  assert.equal(routeFile.total_cost, 20)
  assert.equal(accessFile.graph_id, routeFile.graph_id)
  assert.deepEqual(accessFile.nodes.map(node => node.cost), [0, 10, 20])
})
