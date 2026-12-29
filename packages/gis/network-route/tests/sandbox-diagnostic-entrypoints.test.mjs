/** Exercise source GIS tool entry points against the current Host diagnostic implementation. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { SandboxError } from '../../sandbox-runner/src/index.ts'

const sandboxSource = new URL('../../sandbox-runner/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === '@deepseek-ai/dsh-gis-sandbox-runner' ? sandboxSource : specifier, context)
  },
})

const [{ RouteRunner }, spatialJoin, geometry, { projectTrialDiagnostics }] = await Promise.all([
  import('../src/runner.ts'),
  import('../../spatial-join/src/index.ts'),
  import('../../vector-geometry/src/index.ts'),
  import('../../agent-plugin-creation/src/extension-diagnostics.ts'),
])
const sha256 = value => createHash('sha256').update(value).digest('hex')
const refusal = SandboxError.fromDiagnostic({
  code: 'CRS_MISMATCH', phase: 'preflight', reason: 'MISMATCH', fieldRole: 'crs',
})

async function workspace(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'gis-diagnostic-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('network.route rejects with the original Host diagnostic and creates no route', async t => {
  const root = await workspace(t)
  const runtime = await workspace(t)
  const input = 'assets/graph'
  await mkdir(join(root, input), { recursive: true })
  await mkdir(join(root, 'runs'))
  const files = {}
  for (const [key, path, value] of [['graph', 'graph.gpkg', 'fixture'], ['qc', 'qc.json', '{}']]) {
    await writeFile(join(root, input, path), value)
    files[key] = { path, bytes: Buffer.byteLength(value), sha256: sha256(value) }
  }
  const manifest = JSON.stringify({ files })
  const graphManifest = input + '/manifest.json'
  await writeFile(join(root, graphManifest), manifest)
  const session = { id: 'route-diagnostic', header: { cwd: root } }
  const runner = new RouteRunner({
    sessions: { get: () => session },
    sandboxPolicy: { resolve: () => ({ workspaceRoot: root, mode: 'read-write' }) },
  }, { workspaceRoot: root, runtimeRoot: runtime, timeoutMs: 1000 })
  t.after(() => runner.dispose())
  const worker = t.mock.method(runner, 'worker', async () => { throw refusal })
  await assert.rejects(runner.execute({
    graphManifest, graphManifestSha256: sha256(manifest), outputName: 'route',
    origin: { nodeId: 'a' }, destination: { nodeId: 'b' },
    objective: { metric: 'length', unit: 'm', weightField: 'length_m', turnPolicy: 'REJECT_IF_PRESENT' },
    limits: { timeoutMs: 1000, maxVisitedNodes: 4 },
  }, { agent: { id: session.id, session }, signal: new AbortController().signal }), error => error === refusal)
  assert.equal(worker.mock.callCount(), 1)
  assert.deepEqual(await readdir(join(root, 'runs')), [])
})

const python = '/usr/bin/python3'
const config = {
  python, maxFileBytes: 16777216, maxOutputBytes: 16777216, maxFeatures: 1000, maxFields: 128,
  maxPairs: 10000, maxCandidates: 100000, maxOutputRows: 10000,
  maxVertices: 100000, maxTotalVertices: 200000, maxMemoryBytes: 2147483648, timeoutMs: 30000,
}

async function runTool(t, plugin, root, name, args) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(Native)
  await ctx.plugin(plugin, { ...config, workspaceRoot: root })
  const session = { id: 'diagnostic-session', header: { cwd: root } }
  const { results } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'native-diagnostic', name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal, agent: { id: session.id, session },
  })
  return results[0].result
}

const workerFixture = `
import sys
from pathlib import Path
from osgeo import gdal, ogr, osr
gdal.UseExceptions()
root = Path(sys.argv[1])
def dataset(name, epsg, geometry, wkts):
    ds = ogr.GetDriverByName('GPKG').CreateDataSource(str(root / name))
    crs = osr.SpatialReference()
    crs.ImportFromEPSG(epsg)
    layer = ds.CreateLayer('features', crs, geometry)
    if name != 'mixed.gpkg':
        layer.CreateField(ogr.FieldDefn('amount', ogr.OFTInteger))
    for wkt in wkts:
        row = ogr.Feature(layer.GetLayerDefn())
        row.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
        layer.CreateFeature(row)
dataset('mixed.gpkg', 32631, ogr.wkbUnknown, ['POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0))', 'LINESTRING (0 0, 1 1)'])
dataset('a.gpkg', 32631, ogr.wkbPoint, ['POINT (500000 4000000)'])
dataset('b.gpkg', 32654, ogr.wkbPoint, ['POINT (500000 4000000)'])
`

async function workerWorkspace(t) {
  const root = await workspace(t)
  const broker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'broker.sqlite')
  t.after(() => {
    if (broker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = broker
  })
  execFileSync(python, ['-IB', '-c', workerFixture, root])
  return root
}

function checkToolError(result, code, message) {
  assert.equal(result.isError, true)
  assert.deepEqual(result.error, { info: { code, name: 'SandboxError' }, message })
  assert.deepEqual(result.content, [{ type: 'text', text: 'Error: ' + message }])
}

test('spatial.relate retains the worker CRS mismatch in the native tool result', async t => {
  const root = await workerWorkspace(t)
  const result = await runTool(t, spatialJoin, root, 'spatial.relate', {
    a: { input: 'a.gpkg', layer: 'features' }, b: { input: 'b.gpkg', layer: 'features' },
    mode: 'relation_join', predicate: 'intersects', join_type: 'left',
    b_fields: ['amount'], b_prefix: 'right_', output: 'out.gpkg',
  })
  checkToolError(result, refusal.code, refusal.message)
  assert.ok(!(await readdir(root)).includes('out.gpkg'))
})

test('vector.geometry.measure retains heterogeneous geometry details in the native tool result', async t => {
  const root = await workerWorkspace(t)
  const result = await runTool(t, geometry, root, 'vector.geometry.measure', {
    input: 'mixed.gpkg', layer: 'features', output: 'out.gpkg',
    measurementMode: 'planar_projected', unit: 'metre', measures: ['area'], includePerFeature: false,
  })
  const mixed = SandboxError.fromDiagnostic({
    code: 'HETEROGENEOUS_GEOMETRY', phase: 'preflight', reason: 'MIXED_FAMILIES', fieldRole: 'geometry',
    expected: 'Polygon', actual: 'LineString', featureOrdinal: 2,
  })
  checkToolError(result, mixed.code, mixed.message)
  assert.ok(!(await readdir(root)).includes('out.gpkg'))
})

test('extension trial projections render closed diagnostics and discard untrusted text', () => {
  const trial = { passed: false, error: { phase: 'sandbox', code: refusal.code, sandboxDiagnostic: refusal.diagnostic } }
  assert.deepEqual(projectTrialDiagnostics(trial), {
    passed: false, selfRepair: 'stop', error: { phase: 'sandbox', code: refusal.code, detail: refusal.message },
  })
  const untrusted = { ...trial, error: { ...trial.error,
    sandboxDiagnostic: { ...trial.error.sandboxDiagnostic, message: 'Traceback: /private/secret.gpkg' },
  } }
  assert.doesNotMatch(JSON.stringify(projectTrialDiagnostics(untrusted)), /Traceback|secret\.gpkg/)
})
