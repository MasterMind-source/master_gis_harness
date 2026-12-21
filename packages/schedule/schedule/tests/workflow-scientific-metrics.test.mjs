/** Offline producer readbacks through approved workflows, checkpoints and Host exports. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { Context } from '@deepseek-ai/cordis'
import { csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { runWorkflowNode } from '../../../gis/agent-planning/src/workflow-execution.ts'
import { extensionFixture, extensionReceipt, extensionWorkflow, inspectingDispatch } from '../../../gis/agent-planning/tests/fixtures/workflow-extensions.mjs'
import { InterpolationRunner } from '../../../gis/stat-interpolation/src/runner.ts'
import GisWorkflowDagHost from '../src/workflow-dag-host.ts'
import { GisWorkflowRunner } from '../src/workflow-runner.ts'
import { receiptHash } from '../src/workflow-receipts.ts'

const operator = 'gis_extension_run_operator'
const edge = (fromNodeId, toNodeId, fromPort = 'output') =>
  ({ edgeId: fromNodeId, fromNodeId, fromPort, toNodeId, toPort: 'input' })
const csv = (host, ids) => [...csvTableRecords(host.exportRunComparison('session', ids, 'csv'))].map(row => row.cells)

function decode(worker, source, args) {
  const engine = process.env.GIS_SCI_ENGINE ?? '/usr/bin/docker'
  const socket = process.env.GIS_SCI_SOCKET ?? '/var/run/docker.sock'
  const { format, variable, crs, time_slice, level, target_grid, params } = args
  const input = { worker, source: source.toString('base64'), params,
    decode: { format, variable, crs, time_slice, level, target_grid, max_decompressed_bytes: 2 ** 24, max_chunks: 64 } }
  return JSON.parse(execFileSync(engine, [`--host=unix://${socket}`, 'run', '--rm', '-i', '--pull=never', '--network=none',
    '--read-only', '--cap-drop=ALL', '--user', process.getuid() + ':' + process.getgid(), '--tmpfs', '/tmp:rw,noexec,size=16m',
    'gis-oci-sci:v9', 'python3', '-IB', '-c', `
import base64, json, sys
from pathlib import Path
data = json.load(sys.stdin)
Path('/tmp/worker.py').write_text(data.pop('worker'))
Path('/tmp/source.nc').write_bytes(base64.b64decode(data.pop('source')))
sys.path.insert(0, '/tmp')
import worker
result = worker.run(dict(data, protocol='gis.extension.invoke.v1', kind='codec',
                         inputs={'source': '/tmp/source.nc'}, output_dir='/tmp'))
print(json.dumps(result['value'], allow_nan=False))
`], { input: JSON.stringify(input), timeout: 15000 }))
}

async function setup(t, id, kind = 'operators') {
  const root = mkdtempSync(join(tmpdir(), 'scientific-runs-'))
  const library = join(import.meta.dirname, '../../../../lib', kind, id)
  const descriptor = JSON.parse(readFileSync(join(library, 'descriptor.json')))
  const { install, activate, extensions } = extensionFixture(root)
  const worker = readFileSync(join(library, 'payload/worker.py'), 'utf8')
  let snapshot = install({ ...descriptor, payload: { 'worker.py': Buffer.from(worker) } })
  activate(snapshot)
  const path = join(root, 'workflow.sqlite')
  const app = new Context()
  await app.plugin(LocalFileSystem, { cwd: root })
  app.provide('agents', {})
  app.provide('gisAgentPlanning', { extensions })
  await app.plugin(GisWorkflowDagHost, { databasePath: path })
  const outputs = []
  let afterInterpolation
  const { ctx, agent } = inspectingDispatch(async call => {
    const args = JSON.parse(call.arguments)
    if (call.name === 'spatial.interpolate') {
      const bytes = readFileSync(join(root, args.input))
      const idw = new InterpolationRunner({
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) },
        workspaceFiles: {
          stat: async (_, absolutePath) => ({ absolutePath, bytes: bytes.length, version: 'fixed' }),
          readBytes: async (_, absolutePath, { range: { offset, length } }) =>
            ({ absolutePath, offset, data: bytes.subarray(offset, offset + length), version: 'fixed' }),
        },
      }, { python: '/usr/bin/python3', trustedRoots: [root], maxFileBytes: 2 ** 20, maxSamples: 64, maxCells: 64,
        maxHullChecks: 4096, memoryBytes: 2 ** 30, maxOutputBytes: 65536, timeoutMs: 20000 })
      try {
        const result = await idw.execute(args, { agent, callId: call.id, signal: AbortSignal.timeout(20000) })
        afterInterpolation?.(result)
        return result
      } finally {
        await idw.dispose()
      }
    }
    assert.equal(args.snapshot_id, snapshot.binding.snapshot_id)
    if (call.name === 'gis_format_decode') {
      const value = decode(worker, readFileSync(join(root, args.input_path)), args)
      assert.deepEqual(validateJsonSchemaValue(descriptor.contract.output_schema, value), [])
      return { ...extensionReceipt(snapshot.binding), value }
    }
    const output_dir = join(root, args.output_dir ?? 'call-' + call.id)
    mkdirSync(output_dir)
    const request = { protocol: 'gis.extension.invoke.v1', kind: 'operator', params: args.params, output_dir,
      inputs: Object.fromEntries(Object.entries(args.inputs).map(([key, file]) => [key, join(root, file)])) }
    const result = JSON.parse(execFileSync('/usr/bin/python3', ['-B', '-c',
      'import json,sys,worker;print(json.dumps(worker.run(json.load(sys.stdin)),allow_nan=False))'], {
      cwd: join(snapshot.path, 'payload'), input: JSON.stringify(request), timeout: 15000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENBLAS_NUM_THREADS: '1' },
    }))
    assert.deepEqual(validateJsonSchemaValue(descriptor.contract.output_schema, result.value), [])
    if (result.files.length) assert.deepEqual(JSON.parse(readFileSync(join(output_dir, result.files[0]))), result.value)
    return { ...extensionReceipt(snapshot.binding), value: result.value }
  })
  const get = ctx.get
  ctx.get = name => name === 'fs' ? app.get('fs') : get(name)
  agent.session.header.cwd = root
  const runner = new GisWorkflowRunner(path, agent, async (owner, request, signal) => {
    const result = await runWorkflowNode(ctx, owner, request, signal, extensions)
    outputs.push(result)
    return result
  }, extensions)
  t.after(async () => {
    runner.close()
    await app.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  async function complete(workflow, tamper) {
    afterInterpolation = tamper
    const compiled = await runner.prepareWorkflow(workflow, { workspaceRoot: root })
    const runId = runner.createRun(compiled.workflow, agent.session.id)
    const { run, fence } = runner.getRunSnapshot(runId)
    runner.approveRun(runId, { ...run, ...fence, approvedBy: 'reviewer' })
    const result = await runner.startRun(runId, runner.acquireLease(runId, 'test', fence))
    assert.equal(result.run.state, 'completed', JSON.stringify(result.run.error))
    assert.ok(runner.verifyRunReceiptChain(runId))
    return runId
  }
  function approveVariant(version, original, replacement) {
    const variant = worker.replaceAll(original, replacement)
    assert.notEqual(variant, worker)
    snapshot = install({ ...descriptor, version, payload: { 'worker.py': Buffer.from(variant) } })
    activate(snapshot)
  }
  return { root, library, complete, host: app.gisWorkflowDag, outputs, runner, approveVariant }
}

test('NetCDF QA masks produce comparable finite pixel counts after batch reduction', async t => {
  const codec_extension_id = 'cf-qa-scientific-codec'
  const { root, library, complete, host, outputs } = await setup(t, codec_extension_id, 'codecs')
  const { samples: [sample] } = JSON.parse(readFileSync(join(library, 'demo.json')))
  writeFileSync(join(root, sample.input_file), readFileSync(join(library, sample.input_file)))
  const run = keep_codes => {
    const { codec_params, ...selection } = sample.decode
    const draft = extensionWorkflow('gis_format_decode', { codec_extension_id, ...selection, params: { ...codec_params, keep_codes } })
    draft.nodes.unshift({ nodeId: 'data', kind: 'input', params: { dataType: 'workspace-file[]', batch: {
      keyFields: ['dataset', 'split', 'scene'], sources: { files: { inputs: { input_path: 'path' },
        columns: { dataset: 'string', split: 'string', scene: 'integer', path: 'path' },
        rows: [{ dataset: 'sensor', split: 'temperature-1', scene: 1, path: sample.input_file }] } },
      outputs: { 'extension-output_path': 'decoded/{scene}.tif' },
    } } }, { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } })
    draft.nodes.push({ nodeId: 'stats', kind: 'reduce', params: { strategy: 'numeric-summary', strategyVersion: 2, valueField: 'valid_pixels' } })
    draft.edges = [edge('data', 'each'), { ...edge('each', 'extension'), toPort: 'input_path' }, edge('extension', 'stats', 'value')]
    return complete(draft)
  }
  const ids = [await run([1]), await run([0, 1, 2, 3])]
  const counts = outputs.map(({ value }) => value.value.valid_pixels)
  assert.equal(counts[0], 6)
  assert.ok(counts[1] > counts[0])
  const mean = host.compareRuns('session', ids).rows.find(row => row.metric === 'mean')
  assert.equal(mean.incompatible, false)
  assert.equal(mean.unit, 'pixels')
  assert.equal(mean.cells[1].delta, counts[1] - counts[0])
  assert.ok(csv(host, ids).some(row => row[3] === 'mean' && Number(row[10]) === counts[1] - counts[0]))
})

test('matched observations reduce to comparable statistics from approved batch keys', async t => {
  const extension_id = 'spatiotemporal-validation'
  const { root, library, complete, host, runner, outputs } = await setup(t, extension_id)
  const rows = [1, 2].map(scene => {
    const path = scene + '.json'
    const data = JSON.parse(readFileSync(join(library, 'observations.json')))
    data.target = data.target.slice(0, scene + 2)
    writeFileSync(join(root, path), JSON.stringify(data))
    return { scene, dataset: '=campaign', split: 'validation', path }
  })
  const run = seconds => {
    const draft = extensionWorkflow(operator, { extension_id, params: {
      weighting: 'nearest', radius_m: 1500, time_tolerance_seconds: seconds,
    } })
    draft.nodes.unshift({ nodeId: 'data', kind: 'input', params: { dataType: 'workspace-file[]', batch: {
      keyFields: ['dataset', 'split', 'scene'], sources: { samples: { rows, inputs: { input: 'path' },
        columns: { dataset: 'string', split: 'string', scene: 'integer', path: 'path' } } },
    } } }, { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } })
    draft.nodes.push({ nodeId: 'stats', kind: 'reduce', params: { strategy: 'numeric-summary', strategyVersion: 2, valueField: 'n' } })
    draft.edges = [edge('data', 'each'), edge('each', 'extension'), edge('extension', 'stats', 'value')]
    return complete(draft)
  }
  const ids = [await run(60), await run(0)]
  for (const { value, verifiedFacts } of outputs) {
    const fact = verifiedFacts.find(f => f.sourceField === 'n')
    assert.equal(fact.value, value.value.n)
    assert.equal(fact.readbackHash, receiptHash(value.value))
  }
  const { rows: groups } = host.compareRuns('session', ids)
  const mean = groups.find(row => row.metric === 'mean')
  assert.deepEqual([mean.dataset, mean.split, mean.unit, mean.formulaVersion, mean.incompatible],
    ['=campaign', 'validation', 'pairs', '1+numeric-summary@2', false])
  assert.deepEqual(mean.cells.map(cell => [cell.observations[0].value, cell.delta]), [[3.5, null], [0, -3.5]])
  assert.equal(mean.cells[0].observations[0].readbackHash, runner.getStepReceipt(ids[0], 'stats').metadata.outputsDigest)
  assert.ok(csv(host, ids).some(row => row[1] === "'=campaign" && row[3] === 'mean' && row[10] === "'-3.5"))
  assert.deepEqual(JSON.parse(host.exportRunComparison('session', ids, 'json')).rows, groups)
})

test('IDW and two kriging variograms compare predictions on the same withheld sites', async t => {
  const extension_id = 'spatial-ml-attribution'
  const { root, complete, host, outputs, approveVariant } = await setup(t, extension_id)
  const spatial = { crs: 'EPSG:26918', valueField: 'value', observationSupport: 'point campaign', valueUnit: 'mg/L' }
  const validation = { scheme: 'spatial_block', folds: 3, blockSize: 1, seed: 0 }
  const coordinates = Array.from({ length: 25 }, (_, i) => [i % 5, Math.floor(i / 5)])
  const data = { ...spatial, coordinates, values: coordinates.map(([x, y]) => x * x + 3 * y + x * y),
    targets: [[1.25, 2.5]], validation: { ...validation, origin: [0, 0] } }
  writeFileSync(join(root, 'observations.json'), JSON.stringify(data))
  execFileSync('/usr/bin/python3', ['-IB', '-c', `
import json
from osgeo import gdal, ogr, osr
gdal.UseExceptions()
data = json.load(open("observations.json"))
db = ogr.GetDriverByName("GPKG").CreateDataSource("points.gpkg")
crs = osr.SpatialReference()
crs.ImportFromEPSG(26918)
layer = db.CreateLayer("samples", crs, ogr.wkbPoint)
layer.CreateField(ogr.FieldDefn("value", ogr.OFTReal))
for (x, y), value in zip(data["coordinates"], data["values"]):
    feature = ogr.Feature(layer.GetLayerDefn())
    point = ogr.Geometry(ogr.wkbPoint)
    point.AddPoint_2D(x, y)
    feature.SetGeometry(point)
    feature.SetField("value", value)
    layer.CreateFeature(feature)
db = None
`], { cwd: root })
  const idw = extensionWorkflow('spatial.interpolate', {
    ...spatial, validation, outputDir: 'predicted', layer: 'samples', method: 'idw', extent: [0, 0, 4, 4], cellSize: 1,
    missingSentinels: [], duplicatePolicy: 'reject', missingPolicy: 'reject', extrapolation: 'inside_hull_only',
    idw: { power: 2, neighbors: 1, maxPoints: 12, radius: 20 },
  })
  idw.budget.maxRamMiB = 2048
  idw.nodes.unshift({ nodeId: 'points', kind: 'input', declaredCrs: spatial.crs, declaredUnit: 'meter',
    params: { dataType: 'vector', path: 'points.gpkg' } })
  idw.edges = [edge('points', 'extension')]
  const kriging = (variogram, output_dir = variogram) => complete(extensionWorkflow(operator, {
    extension_id, params: { mode: 'kriging', variogram }, inputs: { 'observations.json': 'observations.json' },
    output_dir,
  }))
  const ids = [await complete(idw), await kriging('spherical'), await kriging('exponential')]
  const pair = ids.slice(0, 2)
  const compared = host.compareRuns('session', pair)
  assert.deepEqual(JSON.parse(host.exportRunComparison('session', pair, 'json')), compared)
  assert.ok(compared.rows.some(row => row.metric === 'rmse' && Math.abs(row.cells[1].delta) > 0))
  const report = host.compareRuns('session', ids)
  const row = report.rows.find(row => row.metric === 'rmse')
  assert.equal(row.incompatible, false)
  const errors = outputs.map(({ value }) => value.cv?.metrics.rmse ?? value.value.metrics.rmse)
  assert.deepEqual(row.cells.map(cell => cell.observations[0].value), errors)
  assert.deepEqual(row.cells.map(cell => cell.delta), [null, errors[1] - errors[0], errors[2] - errors[0]])
  assert.ok(row.cells.slice(1).every(cell => Number.isFinite(cell.delta) && cell.delta !== 0))
  assert.equal(row.cells[0].observations[0].readbackHash, outputs[0].value.validationSha256)
  assert.equal(row.cells[1].observations[0].readbackHash, receiptHash(outputs[1].value.value))
  assert.deepEqual(JSON.parse(host.exportRunComparison('session', ids, 'json')), report)
  assert.ok(csv(host, ids).some(record => record[3] === 'rmse' && record[8] === ids[1] &&
    Number(record[10].replace(/^'/u, '')) === errors[1] - errors[0]))

  const repeatIdw = (outputDir, options, tamper) => {
    const draft = structuredClone(idw)
    const params = draft.nodes.at(-1).params
    params.outputDir = outputDir
    Object.assign(params.idw, options)
    return complete(draft, tamper)
  }
  const tuned = await repeatIdw('tuned', { power: 3 })
  const changed = host.compareRuns('session', [ids[0], tuned]).rows.find(row => row.metric === 'rmse')
  assert.ok(!changed.incompatible && Math.abs(changed.cells[1].delta) > 0)
  const limited = await repeatIdw('limited', { radius: 1.1, neighbors: 3 })
  const differentSites = host.compareRuns('session', [ids[0], limited]).rows.filter(row => row.metric === 'rmse')
  assert.equal(differentSites.length, 2)
  assert.notEqual(differentSites[0].split, differentSites[1].split)
  assert.ok(differentSites.every(row => row.incompatible && row.cells.every(cell => cell.delta === null)))
  let corrupted = false
  await assert.rejects(repeatIdw('tamper', {}, result => {
    writeFileSync(join(root, result.validation), '{}')
    corrupted = true
  }), { code: 'TOOL_FAILED' })
  assert.ok(corrupted)

  const mismatch = async (directory, field) => {
    const runs = [ids[1], await kriging('spherical', directory)]
    const rows = host.compareRuns('session', runs).rows.filter(row => row.metric === 'rmse')
    assert.equal(rows.length, 2)
    assert.notEqual(rows[0][field], rows[1][field])
    assert.ok(rows.every(row => row.incompatible && row.cells.every(cell => cell.delta === null)))
    assert.ok(csv(host, runs).filter(record => record[3] === 'rmse').every(record => record[7] === 'true' && record[10] === ''))
  }
  const write = change => writeFileSync(join(root, 'observations.json'), JSON.stringify({ ...data, ...change }))
  write({ valueUnit: 'g/L' })
  await mismatch('units', 'unit')
  write({ validation: { ...data.validation, seed: 1 } })
  await mismatch('folds', 'split')
  write({ validation: undefined })
  const targets = [await kriging('spherical', 'targets-a'), await kriging('exponential', 'targets-b')]
  const prediction = host.compareRuns('session', targets).rows.find(row => row.metric === 'meanPrediction')
  assert.ok(!prediction.incompatible && Math.abs(prediction.cells[1].delta) > 0)
  write({})
  approveVariant('2', '"formulaVersion": "1"', '"formulaVersion": "2"')
  await mismatch('version', 'formulaVersion')
  approveVariant('3', 'Root mean squared error', 'Pooled root mean squared error')
  await mismatch('definition', 'definition')
})
