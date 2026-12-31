/** Exercise cartography publication, structured refusals and offscreen thematic rendering. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyAtlas } from '@deepseek-ai/dsh-gis-map-atlas'
import { apply as applyCompliance } from '@deepseek-ai/dsh-gis-map-compliance'
import { runCartographyWorker, stageCartographyLayers } from '@deepseek-ai/dsh-gis-map-labeling'
import { apply as applyLayout } from '@deepseek-ai/dsh-gis-map-layout'
import { verifiedCartographyLayout } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { runCartographyJob } from '@deepseek-ai/dsh-gis-map-styling'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SandboxError, type SandboxDiagnostic } from '@deepseek-ai/dsh-gis-sandbox-runner'
import {
  validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue, type ToolDefinition, type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { apply as applyProduction } from '../src/index.ts'
import { manifestSchema } from '../src/pipeline-spec.ts'
import { registerCartographyPipeline } from '../src/pipeline.ts'

const signal = new AbortController().signal
const linuxOnly = { skip: process.platform !== 'linux' }
const secret = 'Traceback: /home/private/secret.gpkg TOKEN=fixture-secret'
const legend = {
  code: 'LAYOUT_OVERFLOW', phase: 'layout', reason: 'LEGEND_OVERFLOW', actualMm: 125, availableMm: 90,
} as const satisfies SandboxDiagnostic
const scaleBar = { ...legend, reason: 'SCALE_BAR_OVERFLOW' } as const satisfies SandboxDiagnostic
const exporter = {
  code: 'EXPORT_FAILED', phase: 'export', reason: 'EXPORT_RESULT', expected: 'Success', actual: 'FileError',
} as const satisfies SandboxDiagnostic

function expectRefusal(diagnostic?: SandboxDiagnostic) {
  return (error: unknown) => {
    assert.ok(error instanceof SandboxError)
    assert.ok(error instanceof HarnessError)
    assert.equal(error.code, diagnostic?.code ?? 'PROCESS_FAILED')
    assert.deepEqual(error.diagnostic, diagnostic)
    assert.equal(error.message, SandboxError.fromDiagnostic(diagnostic).message)
    for (const [field, value] of Object.entries(diagnostic ?? {})) {
      if (field !== 'code') assert.ok(error.message.includes(`${field}=${value}`))
    }
    assert.doesNotMatch(JSON.stringify(error) + (error.stack ?? ''), /secret|Traceback|\/home\/private/u)
    assert.equal(error.cause, undefined)
    return true
  }
}

function workspace(t: TestContext) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'cartography-s4a-'))
  t.after(() => {
    rmSync(base, { recursive: true, force: true })
  })
  const root = join(base, 'workspace')
  mkdirSync(root)
  const config = {
    python: '/usr/bin/python3', trustedRoots: [root], qgisPrefix: '/usr', qgisVersion: '3.44', memoryBytes: 2 ** 30,
    maxZones: 1, maxFileBytes: 1024, maxOutputBytes: 64 * 1024, timeoutMs: 30000,
  }
  return { base, root, config }
}

function toolHost(t: TestContext, root: string) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const tools = new Map<string, ToolDefinition>()
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: root, mode: 'workspace-write' }) })
  ctx.provide('tools', {
    executable: (name: string) => tools.get(name),
    checkGuards: () => undefined,
    register(definition: ToolDefinition) {
      tools.set(definition.name, definition)
      return () => { tools.delete(definition.name) }
    },
  })
  const session = { id: 'session', header: { cwd: root } }
  const exec = { agent: { session, id: session.id }, callId: 'call', signal } as ToolRunContext
  return {
    ctx,
    dispatch: async (name: string, args: object) => {
      const pipeline = new ToolExecutionPipeline(ctx)
      const prepared = await pipeline.prepare({ ...exec, name, arguments: args })
      assert.equal(prepared.kind, 'dispatch')
      return (await pipeline.dispatch(prepared.exec)).result
    },
    execute: (name: string, args: object) => {
      const tool = tools.get(name)
      assert.ok(tool)
      return tool.execute(args, exec)
    },
  }
}

// Substitute the worker transport. The real TS transaction still performs admission, readback and the pre-commit guard.
function workerFixture(t: TestContext) {
  const { base, root, config } = workspace(t)
  const worker = join(base, 'worker-fixture')
  const transcript = join(base, 'requests')
  const reply = join(base, 'reply.json')
  writeFileSync(worker, `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const [base, transcript, reply] = ${JSON.stringify([base, transcript, reply])}
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
let spec, folder, target
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', line => {
  const message = JSON.parse(line)
  fs.appendFileSync(transcript, (message.op ?? 'admit') + '\\n')
  switch (message.op) {
    case undefined:
      spec = message
      if (spec.destination) {
        target = path.join(spec.root, spec.destination.path)
        if (!fs.statSync(path.dirname(target)).isDirectory() || fs.existsSync(target)) process.exit(9)
      }
      folder = fs.mkdtempSync(path.join(base, 'job-'))
      for (const name of ['input', 'output']) fs.mkdirSync(path.join(folder, name))
      send({ claim: { folder } })
      send({ folder, inputs: {}, groups: {} })
      break
    case 'run': {
      if (message.readback) { send({}); break }
      const stdout = fs.readFileSync(reply, 'utf8')
      const outputs = {}
      if (JSON.parse(stdout).ok) {
        const file = spec.destination.files[0]
        fs.writeFileSync(path.join(folder, 'output', file), 'checked')
        outputs[file] = { bytes: 7, sha256: require('node:crypto').createHash('sha256').update('checked').digest('hex') }
      }
      send({ stdout, outputs })
      break
    }
    case 'validate':
      send({})
      break
    case 'commit': {
      const file = path.join(folder, 'output', spec.destination.files[0])
      fs.linkSync(file, target)
      send({ done: true })
      break
    }
    case 'close':
      send({ done: true })
      break
  }
})
`, { mode: 0o700 })
  for (const [key, value] of Object.entries({
    GIS_HOST_PYTHON: worker, GIS_SANDBOX_MODE: 'L1_BWRAP', GIS_RESOURCE_BROKER_DB: join(base, 'broker.sqlite'),
  })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = previous
    })
  }
  return {
    base, root, config,
    spec: { root, worker, inputs: [], inputBytes: 4096, outputBytes: 4096, memoryBytes: config.memoryBytes },
    setReply: (value: object) => { writeFileSync(reply, JSON.stringify(value)) },
    requests: () => existsSync(transcript) ? readFileSync(transcript, 'utf8').trim().split('\n') : [],
  }
}

const destination = (path: string) => ({ path, directory: false, files: ['out.png'] })

void test('both runners publish with first-use runs and nested output parents', linuxOnly, async (t) => {
  const { root, spec, setReply, requests } = workerFixture(t)
  setReply({ ok: true })
  for (const [run, path] of [
    [runCartographyWorker, 'runs/out.png'],
    [runCartographyJob, 'runs/region/edition/out.png'],
  ] as const) {
    const result = await run({ ...spec, destination: destination(path) }, {}, signal, (value, outputs) => {
      assert.equal(outputs['out.png']?.bytes, 7)
      return value
    })
    assert.deepEqual(result, { ok: true })
    assert.equal(readFileSync(join(root, path), 'utf8'), 'checked')
  }
  const transaction = ['admit', 'run', 'run', 'validate', 'commit']
  assert.deepEqual(requests(), [...transaction, ...transaction])
  assert.equal(lstatSync(join(root, 'runs/region/edition')).mode & 0o777, 0o700)
})

void test('rejects symlink parents, workspace aliases, traversal and pre-existing output', linuxOnly, async (t) => {
  const { base, root, spec, requests } = workerFixture(t)
  const outside = join(base, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'runs'))
  symlinkSync(root, join(base, 'alias'))
  const run = (path: string, workspaceRoot = root) =>
    runCartographyJob({ ...spec, root: workspaceRoot, destination: destination(path) }, {}, signal, () => assert.fail())
  await assert.rejects(run('runs/nested/out.png'), { code: 'PATH_DENIED' })
  await assert.rejects(run('new/out.png', join(base, 'alias')), { code: 'PATH_DENIED' })
  await assert.rejects(run('../outside/out.png'), { code: 'PATH_DENIED' })
  await assert.rejects(run(join(outside, 'out.png')), { code: 'PATH_DENIED' })
  assert.equal(existsSync(join(outside, 'nested')), false)
  mkdirSync(join(root, 'existing'))
  const target = join(root, 'existing/out.png')
  writeFileSync(target, 'original')
  await assert.rejects(run('existing/out.png'), { code: 'OUTPUT_EXISTS' })
  assert.equal(readFileSync(target, 'utf8'), 'original')
  assert.deepEqual(requests(), [])
})

void test('refuses a parent inode swap immediately before commit', linuxOnly, async (t) => {
  const { root, spec, setReply, requests } = workerFixture(t)
  setReply({ ok: true })
  const parent = join(root, 'runs/nested')
  const target = destination('runs/nested/out.png')
  await assert.rejects(runCartographyWorker({ ...spec, destination: target }, {}, signal, () => {
    const original = lstatSync(parent, { bigint: true })
    renameSync(parent, join(root, 'runs/replaced'))
    mkdirSync(parent)
    assert.notEqual(lstatSync(parent, { bigint: true }).ino, original.ino)
  }), { code: 'PATH_CHANGED' })
  assert.equal(existsSync(join(root, target.path)), false)
  assert.equal(existsSync(join(root, 'runs/replaced/out.png')), false)
  assert.deepEqual(requests(), ['admit', 'run', 'run', 'validate'])
})

void test('preserves a target created after worker admission', linuxOnly, async (t) => {
  const { root, spec, setReply, requests } = workerFixture(t)
  setReply({ ok: true })
  const target = destination('runs/out.png')
  await assert.rejects(runCartographyJob({ ...spec, destination: target }, {}, signal, () => {
    writeFileSync(join(root, target.path), 'concurrent writer')
  }), { code: 'OUTPUT_EXISTS' })
  assert.equal(readFileSync(join(root, target.path), 'utf8'), 'concurrent writer')
  assert.equal(requests().includes('commit'), false)
})

const cases = [
  [{ error: legend, message: secret, trace: secret }, legend],
  [{ success: false, error: scaleBar, message: secret }, scaleBar],
  [{ error: exporter, message: secret }, exporter],
  [{ error: { ...legend, message: secret }, message: secret }, undefined],
  [{ error: { ...exporter, actual: secret } }, undefined],
  [{ error: { ...legend, actualMm: 1_000_001 } }, undefined],
  [{ error: { ...legend, code: 'UNKNOWN_WORKER_FAILURE' } }, undefined],
  [{ error: 'EXPORT_FAILED', message: secret }, undefined],
  [{ success: false, code: 'EXPORT_FAILED', message: secret }, undefined],
] as const

for (const [name, run] of [['labeling and atlas', runCartographyWorker], ['styling and print', runCartographyJob]] as const) {
  void test(`${name} workers return only Host-rendered exit-0 diagnostics`, linuxOnly, async (t) => {
    const { spec, setReply, requests } = workerFixture(t)
    for (const [value, diagnostic] of cases) {
      setReply(value)
      await assert.rejects(run(spec, {}, signal, () => assert.fail('A failed reply reached readback verification')),
        expectRefusal(diagnostic))
    }
    assert.equal(requests().filter(op => op === 'run').length, cases.length)
    assert.equal(requests().includes('commit'), false)
  })
}

void test('labeling admits 32 distinct layers and refuses a 33rd', () => {
  const layers = Array.from({ length: 33 }, (_, i) => ({ id: `layer-${i}`, title: 'Layer', source: 'layer.geojson' }))
  assert.equal(stageCartographyLayers(layers.slice(0, 32), 'runs/out', 1024).layers.length, 32)
  assert.throws(() => stageCartographyLayers(layers, 'runs/out', 1024), { code: 'INVALID_REQUEST' })
})

void test('map.produce discards legacy worker text in tool results', linuxOnly, async (t) => {
  const { root, config, setReply, requests } = workerFixture(t)
  const { ctx, dispatch } = toolHost(t, root)
  await applyProduction(ctx, config)
  const message = 'BenignCanary'
  for (const [reply, expected] of [
    [{ code: 'PIXEL_LIMIT' }, 'PIXEL_LIMIT'],
    [{ code: 'OUTPUT_SIZE' }, 'OUTPUT_SIZE'],
    [{ code: 'UNTRUSTED' }, 'PROCESS_FAILED'],
    [{ error: legend }, 'LEGEND_OVERFLOW'],
    [{ error: { ...legend, message } }, 'PROCESS_FAILED'],
  ] as const) {
    setReply({ success: false, ...reply, message })
    const result = await dispatch('map.produce', { raster: 'data.tif', style: 'style.json', title: 'Map', output: 'out.png' })
    assert.ok(result.isError)
    const content = JSON.stringify(result.content)
    assert.ok(content.includes(expected), content)
    assert.ok(!content.includes(message))
  }
  assert.ok(!requests().includes('commit'))
})

void test('layout, compliance and atlas adapters sanitize success-false replies before publication', linuxOnly, async (t) => {
  const { root, config, setReply, requests } = workerFixture(t)
  const { ctx, execute } = toolHost(t, root)
  applyLayout(ctx, config)
  applyCompliance(ctx, config)
  applyAtlas(ctx, config)
  const frame = { x: 5, y: 30, width: 100, height: 100, layers: ['towns'] }
  const calls = [
    () => execute('map.export_layout', {
      zones: 'zones.gpkg', statistics: 'stats.json', zoneLayer: 'zones', zoneIdField: 'id', band: 1, output: 'layout.png',
    }),
    () => execute('map.compliance_check', { map: 'map.png', metadata: 'metadata.json', rules: 'rules.json' }),
    () => execute('map.atlas.export', {
      layers: [{ id: 'towns', title: 'Towns', source: 'towns.geojson' }], output: 'runs/atlas',
      spec: {
        coverageLayer: 'towns', crs: 'EPSG:32650', page: { width: 200, height: 150, dpi: 100 },
        main: frame, index: { ...frame, x: 110, extent: [0, 0, 10, 10] },
        scale: { mode: 'fixed', denominator: 5000 }, formats: ['png'],
      },
    }),
  ]
  for (const call of calls) {
    for (const [value, diagnostic] of cases) {
      setReply({ ...value, success: false })
      await assert.rejects(call(), expectRefusal(diagnostic))
    }
  }
  assert.equal(requests().filter(op => op === 'run').length, calls.length * cases.length)
  assert.equal(requests().includes('commit'), false)
  assert.equal(existsSync(join(root, 'layout.png')), false)
  assert.equal(existsSync(join(root, 'compliance-report.json')), false)
  assert.equal(existsSync(join(root, 'runs/atlas')), false)
})

function printReply(folder: string) {
  const identity = (data: Buffer) => ({
    sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length, device: 1, inode: 1,
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const qpt = Buffer.from('<Layout><LayoutItem/></Layout>')
  const { sha256: pngSha256, bytes } = identity(png)
  const selectedArtifact = { file: 'layout.png', sha256: pngSha256, bytes }
  const optional = { required: false, present: false, valid: false, clipped: false }
  const { sha256: qptSha256 } = identity(qpt)
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 1, assetSnapshotDigest: createHash('sha256').update('{"schemaVersion":1,"activePacks":[]}\n').digest('hex'),
    layerCount: 1, selectedFeatureCount: 0, frameCount: 1, placedLabelCount: 0, labeledLayerCount: 0, styledLayerCount: 0,
    selections: [], pages: [], files: [selectedArtifact, { file: 'layout.qpt', sha256: qptSha256, bytes: qpt.length }],
    visualQa: {
      maxRounds: 3, selectedRound: 1, stopReason: 'passed', selectedArtifact,
      rounds: [{ round: 1, pngSha256, adjustments: {}, metrics: {
        blankRatio: 0.5, edgeClipRatio: 0, clippedEdges: [], contrastRatio: 8, labelOverlapRate: 0,
        placedLabelCount: 0, unplacedLabelCount: 0, labelRetentionRatio: 1,
        legend: optional, scaleBar: optional, mapExtents: [[0, 0, 10, 10]], mapExtentClipped: false,
      } }],
    },
  }))
  const files = { 'layout.png': png, 'layout.qpt': qpt, 'production.json': manifest }
  const outputs = Object.fromEntries(Object.entries(files).map(([name, data]) => {
    writeFileSync(join(folder, name), data)
    return [name, identity(data)]
  }))
  return { stdout: JSON.stringify({ manifestSha256: identity(manifest).sha256 }), outputs }
}

async function pipelineFixture(t: TestContext, replaceParentBeforePublish = false) {
  const { base, root, config } = workspace(t)
  const { ctx, execute } = toolHost(t, root)
  let refusal: object | undefined
  const checked = join(base, 'checked')
  mkdirSync(checked)
  await registerCartographyPipeline(ctx, config, () => undefined, {
    async withSandbox(spec, active, inspect) {
      assert.equal(spec.memoryTierGiB, 1)
      assert.equal(spec.memoryBytes, config.memoryBytes)
      assert.ok(lstatSync(join(root, 'runs')).isDirectory())
      return inspect({
        signal: active, input: root, output: checked, inputs: {},
        async run() {
          if (refusal instanceof Error) throw refusal
          return refusal ? { stdout: JSON.stringify(refusal), outputs: {} } : printReply(checked)
        },
        async prepare() {},
        async readback() { assert.equal(refusal, undefined) },
        async sourceHashes() { return {} },
        async artifact() { assert.fail('A failed reply staged an artifact') },
      })
    },
    async runCartographyWorker() { return assert.fail('A single-page job cannot plan an atlas') },
    async publishArtifacts(workspaceRoot, path, products, _signal, verify) {
      assert.equal(refusal, undefined)
      assert.equal(workspaceRoot, root)
      assert.ok(!Buffer.isBuffer(products))
      if (replaceParentBeforePublish) {
        renameSync(join(root, 'runs'), join(root, 'replaced'))
        mkdirSync(join(root, 'runs'))
      }
      await verify()
      const target = join(root, path)
      mkdirSync(target)
      for (const [name, data] of Object.entries(products)) writeFileSync(join(target, name), data, { flag: 'wx' })
    },
    async mkdtemp(prefix) { return mkdtempSync(prefix) },
  })
  return {
    root,
    setRefusal: (value: object) => { refusal = value },
    run: () => execute('map.produce_cartography', {
      layers: [{ id: 'towns', title: 'Towns', source: 'towns.geojson' }],
      layout: {
        page: { width: 200, height: 150, dpi: 100 },
        frames: [{
          id: 'main', role: 'primary', x: 5, y: 30, width: 100, height: 100,
          layers: ['towns'], crs: 'EPSG:32650', extent: [0, 0, 10, 10],
        }],
        title: { x: 5, y: 5, width: 100, height: 15, text: 'Towns', fontSize: 12 },
      },
      output: 'runs/map',
    }),
  }
}

void test('pipeline creates the first runs parent and publishes a checked bundle once', linuxOnly, async (t) => {
  const { root, run } = await pipelineFixture(t)
  assert.equal(existsSync(join(root, 'runs')), false)
  await run()
  const receipt = readFileSync(join(root, 'runs/map/receipt.json'), 'utf8')
  const parsed: unknown = JSON.parse(receipt)
  assert.ok(parsed && typeof parsed === 'object' && 'success' in parsed && parsed.success === true)
  await assert.rejects(run(), { code: 'OUTPUT_EXISTS' })
  assert.equal(readFileSync(join(root, 'runs/map/receipt.json'), 'utf8'), receipt)
})

void test('pipeline refuses a swapped publication parent', linuxOnly, async (t) => {
  const { root, run } = await pipelineFixture(t, true)
  await assert.rejects(run(), { code: 'PATH_CHANGED' })
  assert.equal(existsSync(join(root, 'runs/map')), false)
  assert.equal(existsSync(join(root, 'replaced/map')), false)
})

void test('pipeline stops on closed worker refusals', linuxOnly, async (t) => {
  const { root, setRefusal, run } = await pipelineFixture(t)
  for (const [value, diagnostic] of cases) {
    setRefusal(value)
    if (diagnostic) await assert.rejects(run(), expectRefusal(diagnostic))
    else await assert.rejects(run(), expectProcessFailure)
  }
  assert.equal(existsSync(join(root, 'runs/map')), false)
})

function expectProcessFailure(error: unknown) {
  assert.ok(error instanceof SandboxError)
  assert.deepEqual(error.diagnostic, { code: 'PROCESS_FAILED', phase: 'execute', reason: 'FAILED' })
  assert.match(error.message, /phase=execute reason=FAILED.*Do not retry automatically.*DPI/u)
  assert.doesNotMatch(error.message, /secret|Traceback|private/u)
  assert.equal(error.cause, undefined)
  return true
}

void test('cartography reports a closed failure for a worker that exits without a diagnostic', linuxOnly, async (t) => {
  const { root, setRefusal, run } = await pipelineFixture(t)
  setRefusal(new SandboxError('PROCESS_FAILED', undefined, new Error(secret)))
  await assert.rejects(run(), expectProcessFailure)
  for (const [error, hint] of [
    [{ code: 'INVALID_LAYER', phase: 'input', reason: 'READ_FAILED' }, /layerName/u],
    [{ code: 'INVALID_STYLE', phase: 'input', reason: 'TYPE_MISMATCH', fieldRole: 'geometry' }, /style geometry/u],
    [{ code: 'INVALID_LAYOUT', phase: 'layout', reason: 'RULE_VIOLATION' }, /URI prefixes/u],
    [{ code: 'CRS_GEOGRAPHIC_UNSUPPORTED', phase: 'layout', reason: 'MISMATCH', fieldRole: 'crs' }, /projected metre/u],
    [{ code: 'RENDER_FAILED', phase: 'export', reason: 'FAILED' }, /DPI/u],
  ] as const) {
    setRefusal({ error, message: secret })
    await assert.rejects(run(), { diagnostic: error, message: hint })
  }
  assert.equal(existsSync(join(root, 'runs/map')), false)
})

function parseProductionManifest(bytes: Buffer): InferValue<typeof manifestSchema> {
  const manifest: unknown = JSON.parse(bytes.toString('utf8'))
  assert.deepEqual(validateJsonSchemaValue(valueSchemaSpecToJsonSchema(manifestSchema), manifest, 'manifest'), [])
  return manifest as InferValue<typeof manifestSchema>
}

void test('field-driven quantile and manual styles render a metric Equal Earth map and its NULL legend', linuxOnly, async (t) => {
  const { base, root, config } = workspace(t)
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(base, 'thematic-broker.sqlite')
  t.after(() => {
    if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
    else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
  })
  const qgisVersion = execFileSync(config.python, ['-I', '-B', '-c', 'from qgis.core import Qgis; print(Qgis.QGIS_VERSION)'],
    { encoding: 'utf8' }).trim()
  const { ctx, execute, dispatch } = toolHost(t, root)
  await registerCartographyPipeline(ctx, {
    ...config, qgisVersion, maxFileBytes: 1024 * 1024, maxOutputBytes: 2 * 1024 * 1024,
  }, () => undefined)

  writeFileSync(join(root, 'world.geojson'), JSON.stringify({
    type: 'FeatureCollection',
    features: Array.from({ length: 17 }, (_, i) => {
      const x = -161 + (i % 6) * 55
      const y = -58 + Math.floor(i / 6) * 47
      return {
        type: 'Feature', properties: { growth: i === 16 ? null : i, name: `Country ${i}` },
        geometry: { type: 'Polygon', coordinates: [[[x, y], [x + 20, y], [x + 20, y + 19], [x, y + 19], [x, y]]] },
      }
    }),
  }))
  execFileSync(config.python, ['-I', '-B', '-c', `
from osgeo import gdal
gdal.UseExceptions()
with gdal.VectorTranslate("world.gpkg", "world.geojson", format="GPKG", layerName="countries"):
    pass
`], { cwd: root })
  const palette = ['#023858', '#045a8d', '#0570b0', '#3690c0', '#3a8b36', '#a03e21', '#85346c', '#651750']
  const styles = { id: 'world', kind: 'graduated', geometry: 'polygon', field: 'growth' }
  const extent = [-17_500_000, -8_600_000, 17_500_000, 8_600_000] as const
  const frame = { id: 'main', role: 'primary', x: 8, y: 29, width: 180, height: 88, layers: ['world'], crs: 'EPSG:8857', extent }
  const legendBox = { x: 193, y: 29, width: 58, height: 66, title: 'Growth' }
  const args = {
    layers: [{ id: 'world', title: 'Countries', source: 'world.geojson' }],
    layout: {
      page: { width: 260, height: 146, dpi: 110 }, frames: [frame],
      title: { x: 8, y: 6, width: 180, height: 16, text: 'World growth', fontSize: 16 },
      legend: legendBox, scaleBar: { x: 8, y: 120, width: 100, height: 20 },
    },
  }
  const tool = 'map.produce_cartography'
  const invalid = await dispatch(tool, { ...args, output: 'runs/invalid-schema',
    styles: [{ ...styles, method: 'manual', k: 5, symbols: palette.slice(0, 5).map(color => ({ color })) }] })
  assert.equal(invalid.isError, true)
  assert.match(JSON.stringify(invalid.content), /styles\[0\].*matched 0/u)
  await assert.rejects(execute(tool, { ...args, output: 'runs/invalid-field',
    styles: [{ ...styles, field: 'name', method: 'equal', k: 5, symbols: palette.slice(0, 5).map(color => ({ color })) }] }),
  { diagnostic: { code: 'INVALID_STYLE', phase: 'input', reason: 'TYPE_MISMATCH', fieldRole: 'attribute' } })
  assert.equal(existsSync(join(root, 'runs/invalid-field')), false)

  for (const scenario of [
    { method: 'quantile', breaks: [0, 2, 4, 6, 8, 10, 12, 14, 15], classCounts: Array.from({ length: 8 }, () => 2),
      noDataLabel: 'No data', noDataColor: '#d9d9d9', options: {} },
    { method: 'manual', breaks: [0, 3, 6, 9, 12, 15], classCounts: [3, 3, 3, 3, 4],
      noDataLabel: 'Unavailable', noDataColor: '#ceaa85',
      options: { breaks: [0, 3, 6, 9, 12, 15], noDataLabel: 'Unavailable', noDataColor: '#ceaa85' } },
  ]) {
    const { method, breaks, classCounts, noDataLabel, noDataColor, options } = scenario
    const colors = palette.slice(0, classCounts.length)
    const output = 'runs/' + method
    const layers = method === 'manual'
      ? [{ ...args.layers[0], source: 'world.gpkg', layerName: 'countries' }] : args.layers
    const result = await dispatch(tool, {
      ...args, layers, output,
      styles: [{ ...styles, method, k: colors.length, symbols: colors.map(color => ({ color })), ...options }],
    })
    assert.equal(result.isError, false, method + ': ' + JSON.stringify(result.content))
    const folder = join(root, output)
    const receipt: unknown = JSON.parse(readFileSync(join(folder, 'receipt.json'), 'utf8'))
    assert.ok(receipt && typeof receipt === 'object' && 'tool' in receipt)
    const production = readFileSync(join(folder, 'production.json'))
    const manifest = parseProductionManifest(production)
    assert.deepEqual(manifest.classifications, [{
      layerId: 'world', field: 'growth', method, breaks, classCounts, validCount: 16, nullCount: 1, nodataCount: 0,
    }])
    const visual = manifest.visualQa
    const round = visual.rounds[visual.selectedRound - 1]
    assert.ok(round)
    const { metrics } = round
    for (const component of [metrics.legend, metrics.scaleBar]) {
      assert.deepEqual(component, { required: true, present: true, valid: true, clipped: false })
    }
    const [minX, , maxX] = metrics.mapExtents[0] ?? []
    assert.ok(minX !== undefined && maxX !== undefined)
    assert.ok(minX <= extent[0] && maxX >= extent[2])
    assert.equal(metrics.mapExtentClipped, false)
    const qpt = readFileSync(join(folder, 'layout.qpt'), 'utf8')
    assert.match(qpt, /<authid>EPSG:8857<\/authid>/u)
    assert.match(qpt, /id="dsh-legend"/u)
    assert.match(qpt, /id="dsh-scaleBar"/u)
    assert.match(qpt, /unitLabel="km"/u)
    const qml = readFileSync(join(folder, 'world.qml'), 'utf8')
    assert.match(qml, /&quot;growth&quot; IS NULL/u)
    assert.ok(qml.includes(`label="${noDataLabel}"`))
    assert.match(readFileSync(join(folder, 'style.sld'), 'utf8'), /PropertyIsNull/u)
    const path = output + '/layout.png'
    const selected = readFileSync(join(root, path))
    const claim = { sessionId: 'session', callId: 'call', mode: 'single-v1', path }
    assert.deepEqual(verifiedCartographyLayout(receipt, claim, production), {
      path, mediaType: 'image/png', sha256: createHash('sha256').update(selected).digest('hex'), sizeBytes: selected.length,
    })
    assert.equal(verifiedCartographyLayout(receipt, { ...claim, callId: 'other-call' }, production), undefined)
    assert.equal(verifiedCartographyLayout(receipt, { ...claim, sessionId: 'other-session' }, production), undefined)
    execFileSync(config.python, ['-I', '-B', '-c', `
import json, sys
from qgis.PyQt.QtGui import QImage
image = QImage("layout.png")
assert not image.isNull()
colors, *boxes = json.loads(sys.argv[1])
for box in boxes:
    px = lambda mm: round(mm * image.width() / 260)
    observed = {image.pixelColor(x, y).name()
                for y in range(px(box["y"]), px(box["y"] + box["height"]))
                for x in range(px(box["x"]), px(box["x"] + box["width"]))}
    assert set(colors) <= observed, (box, set(colors) - observed)
`, JSON.stringify([[...colors, noDataColor], frame, legendBox])], { cwd: folder })
  }
  const explicit = await dispatch(tool, { ...args, output: 'runs/explicit',
    styles: [{ ...styles, method: 'jenks', k: 2, values: [0, 5, 10, 15], symbols: palette.slice(0, 2).map(color => ({ color })) }] })
  assert.equal(explicit.isError, false, JSON.stringify(explicit.content))
  const explicitManifest = parseProductionManifest(readFileSync(join(root, 'runs/explicit/production.json')))
  assert.equal(explicitManifest.classifications, undefined)
  assert.equal(explicitManifest.styledLayerCount, 1)
})
