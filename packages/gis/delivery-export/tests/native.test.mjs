import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { Interface } from 'node:readline'
import { crc32 } from 'node:zlib'
import {
  statSync,
  readlinkSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  renameSync,
  copyFileSync,
  readdirSync,
  unlinkSync,
  readFileSync,
  truncateSync,
  existsSync,
  mkdtempSync,
  rmSync,
  openSync,
  readSync,
  closeSync,
} from 'node:fs'
import { boot } from '@deepseek-ai/dsh-app-boot'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Sessions from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { withWorkflowSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { cartographyReceipt } from '@deepseek-ai/dsh-gis-map-styling'
import { visualQaFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { createToolResultMessage, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { png as chartPng, svg as chartSvg } from './zip-fixture.mjs'

const pkg = '@deepseek-ai/dsh-gis-delivery-export'
const name = 'gis.delivery.export'
const file = 256 * 2 ** 20
const hash = (b) => createHash('sha256').update(b).digest('hex')
const full = process.env.STAGE === 'C'
const root = mkdtempSync(join(tmpdir(), 'delivery-'))
const cwd = join(root, 'workspace')
const path = (p) => join(cwd, p)
const config = { python: '/usr/bin/python3', workspaceRoot: cwd, maxSourceBytes: 2 * file, timeoutMs: 120000 }
const report = { confirmed: [], results: [], sources: {}, rejected: {}, package: import.meta.resolve(pkg) }
const data = execFileSync(config.python, ['-I', '-B', '-c', `
import sqlite3, sys
db = sqlite3.connect(':memory:')
db.execute('PRAGMA application_id = 0x47504B47')
db.execute('CREATE TABLE points (id INTEGER PRIMARY KEY)')
sys.stdout.buffer.write(db.serialize())
`])
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000004ec00000348080200000000000000', 'hex')
png.writeUInt32BE(crc32(png.subarray(12, 29)), 29)
function fixture(p, bytes, n = bytes.length) {
  writeFileSync(path(p), bytes)
  truncateSync(path(p), n)
  const fd = openSync(path(p), 'r')
  const buffer = Buffer.alloc(65536),
    h = createHash('sha256')
  for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)); ) h.update(buffer.subarray(0, count))
  closeSync(fd)
  const link = { path: p, sha256: h.digest('hex'), sizeBytes: n }
  report.sources[p] = link
  return link
}

async function deliveryHost(t, root, config, entry, canWrite = () => true) {
  const cwd = config.workspaceRoot
  mkdirSync(cwd)
  const profile = join(root, 'cordis.yml')
  writeFileSync(profile, JSON.stringify([{ id: 'gis-delivery-export', name: entry, required: true, config }]))
  const ctx = await boot(
    'delivery-test',
    profile,
    undefined,
    async (c) => {
      await c.plugin(SystemPrompt)
      await c.plugin(Tools)
      await c.plugin(Native)
      await c.plugin(Sessions)
      await c.plugin(Persistence, { root: join(root, 'sessions'), compression: 'none' })
      await c.plugin(LocalFileSystem, { cwd })
      c.provide('sandboxPolicy', {
        workspaceRoot: cwd,
        resolve: ({ session }) => ({
          mode: canWrite() ? 'workspace-write' : 'read-only',
          workspaceRoot: cwd,
          sessionId: session.id,
        }),
      })
      new WorkspaceFiles(c, { maxBytes: 65536, maxFileBytes: file, maxLines: 100, maxEntries: 100 })
    },
    pathToFileURL(join(import.meta.dirname, '..') + '/').href,
  )
  t.after(async () => {
    await ctx.fiber.dispose()
  })
  return ctx
}

async function deliveryClient(t, ctx, cwd) {
  const session = ctx.sessions.create(undefined, { meta: { cwd } })
  const agent = { session, id: session.id }
  const writer = await ctx.sessionPersistence.create(session.header)
  t.after(async () => {
    await writer.close()
  })
  async function append(type, data) {
    if (['assistant/message', 'tool/result'].includes(type)) session.append(type, data, { surfaceOp: 'append' })
    else session.append(type, data)
    await ctx.sessions.flush(session)
  }
  await append('turn/start', { turn: 1 })
  await append('step/start', { turn: 1, step: 1 })
  async function record(id, output, fields = {}) {
    const value = {
      success: true,
      tool: 'dataset.attributes.clean',
      sessionId: session.id,
      callId: id,
      schemaVersion: 1,
      pluginVersion: '0.2.2-rc.1',
      toolVersion: '0.2.2-rc.1',
      output,
      ...fields,
    }
    const tool = value.tool
    const args = JSON.stringify({ output: output?.path })
    const message = createAssistantMessage({
      content: [{ type: 'tool-call', id, name: tool, arguments: args }],
      source: { provider: 'local', model: 'local' },
    })
    await append('assistant/message', {
      turn: 1,
      step: 1,
      message,
      stream: [
        { type: 'tool-call-chunks', time0: Date.now(), index: 0, id, name: tool, dt: [], args: [args] },
        { type: 'chunk', time: Date.now(), chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
      ],
    })
    await append('tool/call', { turn: 1, step: 1, callId: id, name: tool, arguments: args })
    await append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: id,
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      }),
    })
    await writer.flush()
  }
  let seq = 0
  const call = async (args, signal = new AbortController().signal) => {
    const calls = [{ type: 'tool-call', id: 'export-' + ++seq, name, arguments: JSON.stringify(args) }]
    return (await ctx.tools.execute({ agent, calls, signal })).results[0].result
  }
  const success = async (args) => {
    const r = await call(args)
    assert.equal(r.isError, false, JSON.stringify(r))
    assert.equal(r.value.qc.independentQc, 'NOT_VERIFIED')
    assert.equal(r.value.usage.chunkBytes, 65536)
    assert.ok(Number.isSafeInteger(r.value.usage.workerRssKiB) && r.value.usage.workerRssKiB >= 0)
    assert.ok(r.value.usage.workerRssKiB < 192 * 1024)
    report.results.push(r.value)
    return r.value
  }
  const refuse = async (label, args, pattern, signal) => {
    const result = await call(args, signal)
    assert.equal(result.isError, true, label + JSON.stringify(result))
    if (pattern) assert.match(JSON.stringify(result), pattern)
    if (args.output === 'reject.zip') assert.equal(existsSync(join(cwd, 'reject.zip')), false)
    report.rejected[label] = JSON.stringify(result.content).slice(0, 280)
  }
  return { record, call, refuse, success, session }
}

test('packed tool, native Session, streaming, hard limits, lifecycle and rollback', async (t) => {
  let writable = true
  const ctx = await deliveryHost(t, root, config, pkg, () => writable)
  const loaded = [...ctx.loader.entries()].filter((e) => e.options.name === pkg)
  assert.equal(loaded.length, 1)
  let fiber = loaded[0].fiber
  const plugin = await import(pkg)
  const check = () =>
    assert.deepEqual(
      ctx.tools.schemas().map((t) => t.name),
      [name],
    )
  check()
  await assert.rejects(async () => {
    await ctx.plugin(plugin, config)
  })
  check()
  report.confirmed.push('Loader', 'duplicate registration refused')
  const reload = async (options) => {
    await fiber.dispose()
    assert.deepEqual(ctx.tools.schemas(), [])
    fiber = ctx.plugin(plugin, { ...config, ...options })
    await fiber
    check()
  }
  const client = () => deliveryClient(t, ctx, cwd)
  const { record, success, refuse } = await client()
  const item = fixture('source.gpkg', data)
  const base = { path: item.path, callId: 'clean', output: 'reject.zip' }
  await record('clean', item)
  await record('validation', undefined, { tool: 'dataset.schema_validate', source: item, validationStatus: 'passed' })
  await success({ ...base, output: 'sample.zip', validationCallId: 'validation' })
  await refuse('existing', { ...base, output: 'sample.zip' }, /OUTPUT_EXISTS/)
  await refuse('missing', { ...base, callId: 'missing' }, /PRODUCER/)
  for (const [label, change] of Object.entries({
    tool: { tool: 'unknown' },
    unregistered: { tool: 'dataset.attributes.clean.forged' },
    version: { pluginVersion: 'alien' },
    schema: { schemaVersion: 2 },
    unverified: { pluginVersion: undefined },
    failed: { success: false },
    foreign: { sessionId: 'foreign' },
    pending: { execution: { state: 'running' } },
    stale: { output: { ...item, sha256: '0'.repeat(64) } },
  })) {
    await record(label, item, change)
    await refuse(label, { ...base, callId: label }, label === 'stale' ? /SOURCE_CHANGED/ : /PRODUCER|EXECUTION/)
  }
  await record('dup', item)
  await record('dup', item)
  await refuse('duplicate', { ...base, callId: 'dup' }, /AMBIGUOUS/)
  const outside = join(root, 'outside.gpkg')
  writeFileSync(outside, data)
  symlinkSync(outside, path('alias.gpkg'))
  symlinkSync(root, path('alias'))
  linkSync(outside, path('hard.gpkg'))
  for (const [i, p] of [
    'alias.gpkg',
    'alias/outside.gpkg',
    'hard.gpkg',
    '../outside.gpkg',
    outside,
    './source.gpkg',
    'a/../source.gpkg',
    '%2e%2e/outside.gpkg',
    'C:\\source.gpkg',
  ].entries()) {
    await record('path' + i, { ...item, path: p })
    await refuse('path ' + p, { ...base, callId: 'path' + i, path: p }, /UNAVAILABLE|PATH/)
  }
  await refuse('output traversal', { ...base, output: '../escape.zip' }, /PATH/)
  assert.ok(!existsSync(join(root, 'escape.zip')))
  writeFileSync(path('source.gpkg-wal'), '')
  await refuse('sidecar', base, /SIDECAR/)
  unlinkSync(path('source.gpkg-wal'))
  writable = false
  await refuse('permission', base, /PERMISSION/)
  writable = true
  await reload({ maxSourceBytes: item.sizeBytes - 1 })
  await refuse('configured cap', base, /OPERATION_LIMIT/)
  await reload({ timeoutMs: 1 })
  await refuse('deadline', base, /TIMEOUT/)
  await reload({})
  await success({ ...base, output: 'reload.zip' })
  report.confirmed.push('unload', 'reload')
  const otherDatabase = Buffer.from(data)
  otherDatabase.writeUInt32BE(0, 68)
  for (const [id, bytes] of [['invalid-database', Buffer.alloc(100)], ['wrong-application', otherDatabase]]) {
    const bad = fixture(id + '.gpkg', bytes)
    await record(id, bad)
    await refuse(id, { ...base, callId: id, path: bad.path }, /GPKG_FORMAT/)
  }
  const huge = fixture('too-big.gpkg', data)
  truncateSync(path(huge.path), file + 1)
  await record('huge', { ...huge, sizeBytes: file + 1 })
  await refuse('file+1', { ...base, callId: 'huge', path: huge.path }, /FILE_LIMIT/)
  // Corrupt only the memory counter in an otherwise valid worker response.
  const emit = Interface.prototype.emit
  for (const rssKiB of [undefined, '12', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const lines = t.mock.method(Interface.prototype, 'emit', function (event, ...args) {
      if (event === 'line' && args[0].includes('archive.zip') && args[0].includes('rssKiB')) {
        const reply = JSON.parse(args[0])
        reply.stdout = JSON.stringify({ ...JSON.parse(reply.stdout), rssKiB })
        args[0] = JSON.stringify(reply)
      }
      return emit.call(this, event, ...args)
    })
    try {
      await refuse('invalid rss ' + rssKiB, base, /ZIP_INVALID/)
    } finally {
      lines.mock.restore()
    }
  }
  const atSnapshot = (signal, onInputSnapshot, invoke) => withWorkflowSandbox({
    budget: { maxCpuThreads: 1, maxRamMiB: 4096, maxWallClockSec: 120, allowGpu: false },
    runId: 'delivery', signal, onInputSnapshot,
  }, invoke)
  const during = async (label, change, restore, pattern) => {
    let triggered = false
    const ac = new AbortController()
    try {
      await atSnapshot(ac.signal, () => {
        triggered = true
        change(ac)
      }, () => refuse(label, label === 'output race' ? { ...base, output: 'raced.zip' } : base, pattern, ac.signal))
      assert.ok(triggered)
    } finally {
      restore()
    }
  }
  await during(
    'cancel',
    (ac) => ac.abort(),
    () => {},
    /CANCEL|abort/i,
  )
  await during(
    'revoke',
    () => {
      writable = false
    },
    () => {
      writable = true
    },
    /PERMISSION/,
  )
  await during(
    'root swap',
    () => {
      renameSync(cwd, cwd + '-old')
      mkdirSync(cwd)
      writeFileSync(path(item.path), data)
    },
    () => {
      assert.deepEqual(readdirSync(cwd), [item.path])
      renameSync(cwd, cwd + '-replacement')
      renameSync(cwd + '-old', cwd)
    },
    /ROOT_CHANGED|SOURCE_CHANGED|UNAVAILABLE|ZIP_FAILED/,
  )
  await during(
    'source swap',
    () => {
      renameSync(path(item.path), path('old'))
      copyFileSync(path('old'), path(item.path))
    },
    () => {
      renameSync(path('old'), path(item.path))
    },
    /SOURCE_CHANGED/,
  )
  await during(
    'output race',
    () => writeFileSync(path('raced.zip'), 'intact'),
    () => {},
    /OUTPUT_EXISTS/,
  )
  assert.equal(readFileSync(path('raced.zip'), 'utf8'), 'intact')
  assert.ok(!readdirSync(cwd).some((x) => x.startsWith('.')))
  const retry = await success({ ...base, output: 'retry.zip' })
  assert.equal(retry.usage.sessionBytes, 3 * item.sizeBytes)
  report.confirmed.push('rollback', 'no partial file')
  const large = await client()
  const implicit = { schemaVersion: undefined, toolVersion: undefined, pluginVersion: '1.0.0' }
  const size = full ? file : 65537
  const zones = fixture('zones.gpkg', data, size)
  const stats = fixture('stats.json', '{}')
  const style = fixture('style.json', '{}')
  const map = { ...fixture('map.png', png, size - 4), mediaType: 'image/png' }
  const inputs = [zones, stats, style]
  const layout = {
    ...implicit,
    pluginVersion: undefined,
    tool: 'map.export_layout',
    inputs,
    backend: { name: 'PyQGIS', version: '3.44.12-Solothurn' },
    layout: { width: 1260, height: 840 },
    execution: { state: 'completed' },
    qc: { status: 'PASSED', readbackPassed: true, sourceMatch: true },
  }
  await large.record('map', map, layout)
  await large.record('stats', stats, {
    ...implicit,
    tool: 'raster.zonal_statistics',
    plugin: 'gis-raster-statistics',
    zones,
  })
  const styling = { ...implicit, tool: 'map.create_style', qc: { readbackPassed: true } }
  await large.record('style', style, styling)
  await large.record('foreign', style, { ...styling, sessionId: 'wrong' })
  const multi = { path: map.path, callId: 'map', statisticsCallId: 'stats', styleCallId: 'style', output: 'reject.zip' }
  await large.refuse('wrong companion', { ...multi, styleCallId: 'foreign' }, /PRODUCER/)
  await large.refuse('missing companion', { ...multi, styleCallId: undefined }, /COMPANION/)
  const producer = await client(), consumer = await client()
  await producer.record('data', item)
  const picture = { ...fixture('small.png', png), mediaType: 'image/png' }
  await consumer.record('picture', picture, layout)
  await consumer.record('vector', { ...item, crs: 'EPSG:4326' })
  await consumer.record('image', picture, { ...layout, layout: { ...layout.layout, crs: 'EPSG:4326' } })
  const typed = { ...base, mode: 'bundle-typed-v2', callId: 'vector', additionalCallIds: ['image'] }
  await consumer.refuse('missing CRS', { ...typed, additionalCallIds: ['picture'] }, /ARTIFACT_METADATA/)
  await consumer.refuse('duplicate producer', { ...typed, additionalCallIds: ['vector'] }, /COMPANION/)
  await consumer.refuse('missing producer', { ...typed, additionalCallIds: ['absent'] }, /PRODUCER/)
  const typedResult = await consumer.success({ ...typed, output: 'typed.zip' })
  assert.equal(typedResult.receiptVersion, 'gis.receipt.v2')
  assert.equal(typedResult.manifest.sha256, typedResult.manifestSha256)
  assert.deepEqual(typedResult.members.map(m => m.role), ['spatial-data', 'map-image', 'generated-report'])
  assert.equal(typedResult.members[1].source.sha256, picture.sha256)
  assert.equal(typedResult.members[1].crs, 'EPSG:4326')
  assert(typedResult.verifiedFacts.every(f => /^[a-f0-9]{64}$/.test(f.readbackHash)))
  const sourceSessionId = producer.session.id
  const sourceRevision = hash((await ctx.sessionPersistence.stat(sourceSessionId)).revision)
  const mixed = { ...base, mode: 'bundle-mixed-v1', callId: 'data', mapCallId: 'picture',
    sourceSessionId, sourceRevision, project: 'trusted', projectRevision: 3 }
  await consumer.refuse('missing project authorization', mixed, /SESSION/)
  let grants = 0, revoked = false
  const off = ctx.on('gis/authorize-receipt-v1', async (exec, request) => {
    assert.equal(exec.agent.session.id, consumer.session.id)
    if (request.project !== mixed.project || request.projectRevision !== 3 || request.sessionId !== sourceSessionId) return
    if (revoked && ++grants > 1) return
    return item
  })
  try {
    await consumer.refuse('unauthorized', { ...mixed, project: 'other' }, /SESSION/)
    await consumer.refuse('stale project', { ...mixed, projectRevision: 2 }, /SESSION/)
    await consumer.refuse('stale source', { ...mixed, sourceRevision: 'wrong' }, /SESSION_CHANGED/)
    await consumer.refuse('traversal', { ...mixed, path: '../source.gpkg' }, /SOURCE_NOT_RECORDED/)
    revoked = true
    await consumer.refuse('revoked before publication', mixed, /SESSION/)
    revoked = false
    const changed = Buffer.from(data)
    changed[changed.length - 1] ^= 1
    writeFileSync(path(item.path), changed)
    await consumer.refuse('changed after receipt', mixed, /SOURCE_CHANGED/)
    writeFileSync(path(item.path), data)
    const one = await consumer.success({ ...mixed, output: 'mixed.zip' })
    const two = await consumer.success({ ...mixed, output: 'again.zip' })
    assert.equal(one.version, 'bundle-mixed-v1')
    assert.equal(one.output.sha256, two.output.sha256)
    execFileSync(config.python, ['-I', '-B', '-c', `
import hashlib,json,sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.namelist()==['data/source.gpkg','map/map.png','report.json','MANIFEST_SHA256.json']
    assert z.testzip() is None
    manifest=z.read('MANIFEST_SHA256.json')
    assert hashlib.sha256(manifest).hexdigest()==sys.argv[2]
    entries=json.loads(manifest)['entries']
    assert [e['packagePath'] for e in entries]==z.namelist()[:-1]
    for entry in entries:
        assert hashlib.sha256(z.read(entry['packagePath'])).hexdigest()==entry['sha256']
`, path('mixed.zip'), one.manifestSha256])
    report.confirmed.push('mixed ZIP independent readback and deterministic bytes')
  } finally { off() }
  const bigger = { ...fixture('bigger.png', png, size - 3), mediaType: 'image/png' }
  await large.record('extra', bigger, layout)
  if (!full) await reload({ maxSourceBytes: 2 * size })
  await large.refuse('operation+1', { ...multi, callId: 'extra', path: bigger.path }, /OPERATION_LIMIT/)
  if (full) {
    const ac = new AbortController()
    function anonymousFiles() {
      const sizes = []
      for (const id of readdirSync('/proc/self/fd')) {
        const descriptor = '/proc/self/fd/' + id
        try {
          if (readlinkSync(descriptor).startsWith(cwd + '/#')) sizes.push(statSync(descriptor).size)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
      return sizes
    }
    const monitor = setInterval(() => {
      const n = anonymousFiles().find((value) => value > 65536 && value < file)
      if (n) {
        report.cancelledAtBytes = n
        ac.abort()
        clearInterval(monitor)
      }
    }, 3)
    try {
      await large.refuse('cancel during write', multi, /CANCEL|abort/i, ac.signal)
    } finally {
      clearInterval(monitor)
    }
    assert.ok(report.cancelledAtBytes)
    assert.deepEqual(anonymousFiles(), [])
  }
  const first = await large.success({ ...multi, output: 'thematic.zip' })
  assert.equal(first.usage.sourceBytes, 2 * size)
  if (full) {
    const barrier = Promise.withResolvers()
    const pending = atSnapshot(new AbortController().signal, barrier.resolve,
      () => large.success({ ...multi, output: 'second.zip' }))
    await Promise.race([barrier.promise, pending])
    await large.refuse('concurrent reservation', multi, /SESSION_LIMIT/)
    const second = await pending
    assert.equal(second.usage.sessionBytes, 2 ** 30)
    await reload({})
    await large.refuse('session limit after reload', multi, /SESSION_LIMIT/)
  }
  await fiber.dispose()
  for (const overrides of [{ timeoutMs: 120001 }, { maxSourceBytes: 2 * file + 1 }]) {
    await assert.rejects(async () => {
      await ctx.plugin(plugin, { ...config, ...overrides })
    })
    assert.deepEqual(ctx.tools.schemas(), [])
  }
  report.confirmed.push('configuration ceilings')
  report.workspace = cwd
  report.hostPeakKiB = process.resourceUsage().maxRSS
  assert.ok(report.hostPeakKiB < 320 * 1024)
  report.status = 'PASS'
  if (process.env.E) writeFileSync(join(process.env.E, full ? 'host.json' : 'unit.json'), JSON.stringify(report, null, 2))
})

test('session delivery selects a verified chart PNG and keeps spatial checks separate', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chart-delivery-'))
  const cwd = join(root, 'workspace')
  try {
    const entry = new URL('../src/index.ts', import.meta.url).href
    const ctx = await deliveryHost(t, root, { ...config, workspaceRoot: cwd }, entry)
    const { record, success, refuse } = await deliveryClient(t, ctx, cwd)
    mkdirSync(join(cwd, 'charts'))
    const picture = { path: 'charts/chart.png', sha256: hash(chartPng), sizeBytes: chartPng.length,
      format: 'png', mediaType: 'image/png' }
    writeFileSync(join(cwd, picture.path), chartPng)
    const alternate = { path: 'charts/chart.svg', sha256: hash(chartSvg), sizeBytes: chartSvg.length,
      format: 'svg', mediaType: 'image/svg+xml' }
    const metadata = JSON.stringify({ chartType: 'bar', files: [alternate, picture] })
    const chart = {
      tool: 'map.statistics.chart', plugin: 'gis-map-statistics', schema_id: 'gis-harness/statistical-chart-receipt@1.0',
      success: undefined, schemaVersion: undefined, pluginVersion: undefined, toolVersion: undefined,
      chartType: 'bar', chartMetadata: { path: 'charts/chart.json', sha256: hash(metadata), sizeBytes: Buffer.byteLength(metadata) },
      outputs: [alternate, picture], qc: { status: 'PASSED', readbackPassed: true }, summary: { n: 2 },
    }
    await record('chart', undefined, chart)
    const base = { path: picture.path, callId: 'chart', output: 'reject.zip' }
    await refuse('unrecorded chart path', { ...base, path: 'charts/other.png' }, /SOURCE_NOT_RECORDED/)
    await refuse('chart with map companions', { ...base, statisticsCallId: 'stats', styleCallId: 'style' }, /COMPANION/)
    await refuse('spatial bundle with chart primary', { ...base, mode: 'bundle-typed-v2', additionalCallIds: ['other'] }, /COMPANION/)
    const vector = { path: 'vector.gpkg', sha256: hash(data), sizeBytes: data.length }
    writeFileSync(join(cwd, vector.path), data)
    await record('vector', { ...vector, crs: 'EPSG:4326' })
    await record('no-crs', vector)
    const typed = { ...base, path: vector.path, callId: 'vector', mode: 'bundle-typed-v2', additionalCallIds: ['chart'] }
    await refuse('spatial bundle with a chart companion', typed, /RECEIPT_LINK|PRODUCER/)
    await refuse('spatial bundle missing CRS', { ...typed, callId: 'no-crs' }, /ARTIFACT_METADATA/)
    await record('map-without-inputs', picture, {
      tool: 'map.export_layout', schemaVersion: undefined, pluginVersion: undefined, toolVersion: undefined,
      backend: { name: 'PyQGIS', version: '3.44.12-Solothurn' }, layout: { width: 1260, height: 840 },
      execution: { state: 'completed' }, qc: { ...chart.qc, sourceMatch: true },
    })
    await refuse('spatial map with no recorded inputs', { ...base, callId: 'map-without-inputs' }, /PRODUCER/)
    for (const [callId, patch, code] of [
      ['missing-readback', { qc: { status: 'PASSED' } }, /PRODUCER/],
      ['failed-readback', { qc: { status: 'PASSED', readbackPassed: false } }, /PRODUCER/],
      ['ambiguous', { outputs: [picture, picture] }, /SOURCE_NOT_RECORDED/],
      ['stale-digest', { outputs: [{ ...picture, sha256: '0'.repeat(64) }] }, /SOURCE_CHANGED/],
      ['wrong-format', { outputs: [{ ...picture, format: 'svg' }] }, /ARTIFACT_METADATA/],
    ]) {
      await record(callId, undefined, { ...chart, ...patch })
      await refuse(callId, { ...base, callId }, code)
    }
    const result = await success({ ...base, output: 'chart.zip' })
    assert.equal(result.version, 'single-v1')
    assert.deepEqual(result.source, { path: picture.path, sha256: picture.sha256 })
    const [member] = result.members
    assert.equal(member.role, 'chart-image')
    assert.equal(member.mediaType, 'image/png')
    assert.equal(member.source.tool, 'map.statistics.chart')
    assert.equal(member.source.recordedPath, picture.path)
    assert.equal(member.source.producerQc.readbackPassed, true)
    assert.equal(Object.hasOwn(member, 'crs'), false)
    execFileSync(config.python, ['-I', '-B', '-c', `
import hashlib, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.namelist() == ['map/map.png', 'manifest.json']
    [member] = json.loads(archive.read('manifest.json'))['entries']
    assert hashlib.sha256(archive.read(member['packagePath'])).hexdigest() == member['sha256'] == sys.argv[2]
`, join(cwd, 'chart.zip'), picture.sha256])
  } finally {
    t.after(() => rmSync(root, { recursive: true, force: true }))
  }
})

function productionReceipt(sessionId, callId, png, { extraFile, selected = false } = {}) {
  const preview = { file: 'layout.png', sha256: hash(png), bytes: png.length }
  const files = [preview, { file: 'layout.qpt', sha256: hash('template'), bytes: 8 }]
  if (extraFile) files.push({ ...preview, file: extraFile })
  const component = { required: false, present: false, valid: false, clipped: false }
  const metrics = {
    blankRatio: 0.5, edgeClipRatio: 0, clippedEdges: [], contrastRatio: 5, labelOverlapRate: 0,
    placedLabelCount: 0, unplacedLabelCount: 0, labelRetentionRatio: 1, legend: component, scaleBar: component,
    mapExtents: [[0, 0, 10, 10]], mapExtentClipped: false,
  }
  const visualQa = { maxRounds: 1, selectedRound: 1, selectedArtifact: preview, stopReason: 'passed',
    rounds: [{ round: 1, adjustments: {}, metrics, pngSha256: preview.sha256 }] }
  const manifest = {
    schemaVersion: 1, assetSnapshotDigest: hash('assets'), layerCount: 1, selectedFeatureCount: 0, selections: [],
    frameCount: 1, placedLabelCount: 0, labeledLayerCount: 0, styledLayerCount: 0, files, pages: [], visualQa,
    ...(selected && { selectedBundle: 'baseline', baselineEvidence: { preview, metrics, files },
      requiredFiles: files.map(row => row.file), atlasFormats: [] }),
  }
  // The native manifest retains Python number formatting and a final newline.
  const json = JSON.stringify(manifest)
  const bytes = Buffer.from(selected ? json : json.replace('"contrastRatio":5', '"contrastRatio":5.0') + '\n')
  const receipt = cartographyReceipt({ sessionId, callId, plugin: 'gis-map-production', tool: 'map.produce_cartography' }, {
    path: 'runs/map/production.json', sha256: hash(bytes), sizeBytes: bytes.length, mediaType: 'application/json',
  }, [
    ['layerCount', 1, 'layers', 'Frozen layers in the production manifest'],
    ['selectedFeatureCount', 0, 'features', 'Selection feature IDs verified against their frozen layers'],
    ['layoutFrameCount', 1, 'frames', 'Read-back QPT map frames'],
    ['layoutPlacedLabelCount', 0, 'labels', 'Checked label placements on the print layout'],
    ['atlasPageCount', 0, 'pages', 'Coverage pages verified against the plan'],
    ['fileCount', files.length, 'files', 'Checked cartography files in the production manifest'],
    ...visualQaFacts(visualQa),
  ])
  return { bytes, value: { ...receipt, manifest, schemaVersion: undefined, toolVersion: undefined } }
}

test('cartography delivery binds one Session layout to the published production manifest', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'layout-delivery-'))
  const cwd = join(root, 'workspace')
  const ctx = await deliveryHost(t, root, { ...config, workspaceRoot: cwd }, pkg)
  const client = await deliveryClient(t, ctx, cwd)
  const other = await deliveryClient(t, ctx, cwd)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = { path: 'runs/map/layout.png', callId: 'production', output: 'reject.zip' }
  const member = join(cwd, base.path)
  const manifest = join(cwd, 'runs/map/production.json')
  mkdirSync(join(cwd, 'runs/map'), { recursive: true })
  const prepare = async (id, png = chartPng, options, patch) => {
    const { bytes, value } = productionReceipt(client.session.id, id, png, options)
    writeFileSync(manifest, bytes)
    writeFileSync(member, png)
    await client.record(id, value.output, { ...value, ...patch })
    return { bytes, value }
  }
  const { bytes, value } = await prepare(base.callId)
  const files = () => readdirSync(cwd, { recursive: true }).sort()
  const reject = async (label, change, pattern, caller = client) => {
    const before = files()
    await caller.refuse(label, { ...base, ...change }, pattern)
    assert.deepEqual(files(), before, label)
  }

  await t.test('single-v1 archives only the authenticated layout and the delivery manifest', async () => {
    const result = await client.success({ ...base, mode: 'single-v1', output: 'layout.zip' })
    assert.equal(result.version, 'single-v1')
    assert.deepEqual(result.source, { path: base.path, sha256: hash(chartPng) })
    assert.deepEqual(result.inputs, [{ ...result.source, sizeBytes: chartPng.length }])
    assert.equal(result.members.length, 1)
    const [entry] = result.members
    assert.equal(entry.mediaType, 'image/png')
    assert.equal(entry.role, 'map-image')
    assert.equal(entry.source.sessionId, client.session.id)
    assert.equal(entry.source.callId, base.callId)
    assert.equal(entry.source.tool, value.tool)
    assert.equal(entry.source.recordedPath, base.path)
    const archived = execFileSync(config.python, ['-I', '-B', '-c', `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.namelist() == ['map/map.png', 'manifest.json']
    [member] = json.loads(archive.read('manifest.json'))['entries']
    assert member == json.loads(sys.argv[2])
    sys.stdout.buffer.write(archive.read(member['packagePath']))
`, join(cwd, 'layout.zip'), JSON.stringify(entry)])
    assert.deepEqual(archived, chartPng)
  })

  await t.test('rejects foreign history even with a project grant, companions and unrelated JSON', async () => {
    await reject('missing receipt', {}, /PRODUCER/, other)
    const sourceSessionId = client.session.id
    const sourceRevision = hash((await ctx.sessionPersistence.stat(sourceSessionId)).revision)
    const off = ctx.on('gis/authorize-receipt-v1', async () => value.output)
    try {
      await reject('foreign project layout', { sourceSessionId, sourceRevision, project: 'trusted', projectRevision: 1 },
        /PRODUCER/, other)
    } finally { off() }
    await reject('thematic layout', { statisticsCallId: 'stats', styleCallId: 'style' }, /COMPANION/)
    await reject('typed layout', { mode: 'bundle-typed-v2', additionalCallIds: ['extra'] }, /COMPANION/)
    await reject('mixed layout', { mode: 'bundle-mixed-v1', mapCallId: 'map' }, /COMPANION/)
    await reject('validation on layout', { validationCallId: 'qc' }, /COMPANION/)
    await reject('manifest as primary', { path: value.output.path }, /PATH/)
    await client.record('style', value.output, { tool: 'map.create_style', pluginVersion: '1.0.0',
      schemaVersion: undefined, toolVersion: undefined, qc: { readbackPassed: true } })
    await reject('unrelated JSON producer', { callId: 'style' }, /SOURCE_NOT_RECORDED/)
    await reject('unrelated JSON file', { callId: 'style', path: value.output.path }, /PATH/)
  })

  await t.test('rejects wrong directories, traversal and linked files even with the right bytes', async () => {
    mkdirSync(join(cwd, 'runs/other'))
    const alternate = join(cwd, 'runs/other/layout.png')
    writeFileSync(alternate, chartPng)
    for (const path of ['runs/other/layout.png', 'runs/map/../map/layout.png', 'runs/map/other.png']) {
      await reject(path, { path }, /SOURCE_NOT_RECORDED/)
    }
    for (const target of [member, manifest]) {
      const original = join(root, 'saved')
      renameSync(target, original)
      try {
        for (const link of [symlinkSync, linkSync]) {
          link(original, target)
          await reject(link.name + target, {}, /PATH/)
          unlinkSync(target)
        }
      } finally { renameSync(original, target) }
    }
    const directory = join(cwd, 'runs/map')
    const saved = join(root, 'saved-directory')
    renameSync(directory, saved)
    symlinkSync(saved, directory)
    try {
      await reject('linked production directory', {}, /PATH/)
    } finally {
      unlinkSync(directory)
      renameSync(saved, directory)
    }
  })

  await t.test('rejects size and digest changes, including a byte-only manifest edit', async () => {
    writeFileSync(manifest, Buffer.concat([bytes.subarray(0, -1), Buffer.from(' ')]))
    await reject('manifest digest', {}, /SOURCE_NOT_RECORDED/)
    writeFileSync(manifest, bytes.subarray(1))
    await reject('manifest size', {}, /SOURCE_CHANGED/)
    writeFileSync(manifest, bytes)
    writeFileSync(member, chartPng.subarray(1))
    await reject('layout size', {}, /SOURCE_CHANGED/)
    const changed = Buffer.from(chartPng)
    changed[changed.length - 1] ^= 1
    writeFileSync(member, changed)
    await reject('layout digest', {}, /SOURCE_CHANGED/)
    writeFileSync(member, chartPng)
  })

  await t.test('refuses a replacement after ZIP validation and removes all staging files', async () => {
    for (const target of [member, manifest]) {
      let swapped = false
      const signal = new AbortController().signal
      await withWorkflowSandbox({
        budget: { maxCpuThreads: 1, maxRamMiB: 4096, maxWallClockSec: 120, allowGpu: false },
        runId: 'layout-swap', signal,
        beforeCommit([archive]) {
          assert.ok(existsSync(archive.stagedPath))
          const replacement = join(root, 'replacement')
          copyFileSync(target, replacement)
          renameSync(replacement, target)
          swapped = true
          return () => assert.fail('replacement committed')
        },
      }, () => reject('pre-publish swap ' + target, {}, /SOURCE_CHANGED/))
      assert.ok(swapped)
    }
  })

  await t.test('rejects forged identity, facts and ambiguous member lists', async () => {
    for (const [callId, patch] of [
      ['foreign', { sessionId: other.session.id }], ['wrong-call', { callId: 'other' }],
      ['forged-card', { deliveryCard: 'forged' }], ['forged-facts', { verifiedFacts: [] }],
    ]) {
      await prepare(callId, chartPng, undefined, patch)
      await reject(callId, { callId }, /PRODUCER/)
    }
    for (const [i, extraFile] of ['layout.png', 'LAYOUT.PNG', '../layout.png'].entries()) {
      const callId = 'extra-' + i
      await prepare(callId, chartPng, { extraFile })
      await reject(extraFile, { callId }, /PRODUCER/)
    }
  })

  await t.test('checks the PNG signature even when size, digest and receipt agree', async () => {
    const corrupt = Buffer.from(chartPng)
    corrupt[7] ^= 1
    for (const [callId, data] of [['non-png', chartSvg], ['signature', corrupt]]) {
      await prepare(callId, data)
      await reject(callId, { callId }, /PNG_FORMAT/)
    }
    await prepare('selected', chartPng, { selected: true })
    const retry = await client.success({ ...base, callId: 'selected', output: 'selected.zip' })
    assert.equal(retry.usage.sessionBytes, 2 * chartPng.length)
    assert.equal(retry.version, 'single-v1')
  })
})
