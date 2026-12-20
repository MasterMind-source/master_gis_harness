/** Offline composition fixture. Install both tarballs in the test host beside the native services. */
import { boot } from '@deepseek-ai/dsh-app-boot'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
const services = ['session', 'session-projection', 'system-prompt', 'tools', 'subprocess-local', 'tool-executor-native']
const style = 'map.create_style'
const produce = 'map.produce'

test('packed maps share a native Session, reject conflict and duplicate publication, cancel and reload', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'maps-'))
  const workspace = process.env.GIS_RENDER_WORKSPACE ?? temp
  const config = {
    python: '/usr/bin/python3', qgisPrefix: '/usr', qgisVersion: '3.44.12-Solothurn',
    maxZones: 256, memoryBytes: 2147483648, timeoutMs: 120000,
    maxFileBytes: 16777216, maxOutputBytes: 2097152, trustedRoots: [workspace],
  }
  const profile = join(temp, 'cordis.yml')
  write(profile, [
    ...services.map(id => ({ id, name: '@deepseek-ai/dsh-' + id })),
    { id: 'policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'styling', name: '@deepseek-ai/dsh-gis-map-styling', config: { trustedRoots: [workspace] } },
    { id: 'production', name: '@deepseek-ai/dsh-gis-map-production', config },
  ])
  const ctx = await boot('map-fixture', profile, undefined, undefined, new URL('.', import.meta.url).href)
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(temp, { recursive: true, force: true })
  })
  const plugins = [...ctx.loader.entries()].filter(e => e.options.name.includes('dsh-gis-'))
  const entries = Object.fromEntries(plugins.map(e => [e.options.id, e]))
  const { styling, production } = entries
  assert.equal(plugins.length, 2)
  const names = () => ctx.tools.schemas().map(s => s.name).sort()
  const both = [style, produce]
  assert.deepEqual(names(), both)
  const schemas = ctx.tools.schemas().filter(s => s.name === produce)
  const snapshot = new URL('model-schema.snapshot.json', import.meta.url)
  assert.deepEqual(schemas, JSON.parse(readFileSync(snapshot)))
  const report = { entries: plugins.map(e => import.meta.resolve(e.options.name)), calls: [], config }
  const session = ctx.sessions.create('maps', { meta: { cwd: workspace } })
  const agent = { session, id: session.id, ctx }
  const send = async (name, args, refusal, signal = AbortSignal.timeout(120000)) => {
    const calls = [{ type: 'tool-call', arguments: JSON.stringify(args), name, id: 'map-' + report.calls.length }]
    const reply = (await ctx.tools.execute({ calls, signal, agent })).results[0].result
    report.calls.push({ name, args, reply })
    assert.equal(reply.isError, Boolean(refusal), JSON.stringify(reply.content))
    if (refusal) return assert.match(JSON.stringify(reply.content), refusal)
    const bytes = readFileSync(join(workspace, args.output))
    assert.equal(bytes.length, reply.value.output.sizeBytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), reply.value.output.sha256)
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.value)
    return reply.value
  }
  const legacy = { output: 'base.json', upperBounds: [1.5],
    classes: [{ color: '#176635', label: 'Low' }, { color: '#422617', label: 'High' }],
    noData: { label: 'Missing', color: '#555555' } }
  await send(style, legacy)
  await send(style, legacy, /OUTPUT_EXISTS/)
  execFileSync(config.python, ['-B', '-I', '-c', `
from osgeo import gdal, osr
import numpy as np
gdal.UseExceptions()
with gdal.GetDriverByName('GTiff').Create('data.tif', 12, 10, 1) as ds:
    p = osr.SpatialReference()
    p.ImportFromEPSG(32613)
    ds.SetSpatialRef(p)
    ds.SetGeoTransform([420000, 20, 0, 4438000, 0, -20])
    ds.GetRasterBand(1).WriteArray(1 + np.indices((10, 12))[1] % 2)
`], { cwd: workspace })
  const args = { title: 'Forest', raster: 'data.tif', style: legacy.output, output: 'fixed.png' }
  const fixed = await send(produce, args)
  assert.deepEqual([fixed.map.width, fixed.map.height], [1260, 840])
  await send(produce, args, /OUTPUT_EXISTS/)
  const controller = new AbortController()
  const phases = channel('dsh.gis.coldstart')
  let cancelled
  let settled
  const cancelAfterRender = ({ phase, transactionId }) => {
    if (phase === 'worker_execute') {
      cancelled = transactionId
      controller.abort()
    }
    if (phase === 'output_readback_settle') settled = transactionId
  }
  phases.subscribe(cancelAfterRender)
  try {
    await send(produce, { ...args, output: 'cancel.png' }, /CANCELLED|abort/i, controller.signal)
    assert.ok(cancelled)
    assert.equal(settled, cancelled)
    assert.ok(!existsSync(join(workspace, 'cancel.png')))
    assert.deepEqual(readdirSync(workspace).filter(name => name.startsWith('.gis-task-')), [])
    report.cancelledWorkerExited = true
  } finally {
    phases.unsubscribe(cancelAfterRender)
  }
  const disable = async entry => {
    await entry.update({ disabled: true })
    await ctx.loader.await()
  }
  const enable = async (entry, options = {}) => {
    await entry.update({ disabled: false, ...options })
    await ctx.loader.await()
    await entry.fiber.await()
  }
  await disable(production)
  assert.deepEqual(names(), [style])
  const release = ctx.tools.register({ name: produce, description: 'Occupied', parameters: { type: 'object', properties: {} },
    execute: async () => 'occupied', output: { schema: { type: 'string' }, render: () => [] } })
  await assert.rejects(enable(production), /map.produce/)
  assert.deepEqual(names(), both)
  assert.equal(ctx.tools.schemas().find(s => s.name === produce).description, 'Occupied')
  await disable(production)
  await disable(styling)
  assert.deepEqual(names(), [produce])
  release()
  assert.deepEqual(names(), [])
  report.rollback = true
  await enable(styling)
  const groupC = { ...config, maxFileBytes: 268435456, maxOutputBytes: 8388608 }
  await enable(production, { config: { ...groupC, maxOutputBytes: 128 } })
  await send(produce, { ...args, output: 'over.png' }, /OUTPUT_SIZE/)
  assert.ok(!existsSync(join(workspace, 'over.png')))
  await disable(production)
  await enable(production, { config: { ...groupC, maxOutputBytes: 16777216, cartography: true } })
  assert.deepEqual(names(), [...both, 'map.produce_cartography'])
  await disable(production)
  await enable(production, { config: groupC })
  assert.deepEqual(names(), both)
  report.reload = groupC
  mkdirSync(join(workspace, '输出'))
  const v2 = { ...legacy, output: 'two.json', schemaVersion: 2, noData: { label: '空白', color: '#ffffff' } }
  await send(style, v2)
  const thematic = { ...args, layoutVersion: 2, title: '森林变化图', widthMm: 210, heightMm: 148, dpi: 150,
    style: v2.output, output: '输出/森林.png' }
  const rendered = await send(produce, thematic)
  assert.deepEqual(rendered.map.thematic.classCounts, [60, 60])
  await send(produce, thematic, /OUTPUT_EXISTS/)
  await send(produce, { ...thematic, widthMm: 420, dpi: 300, output: 'big.png' }, /PIXEL_LIMIT/)
  assert.ok(!existsSync(join(workspace, 'big.png')))
  if (process.env.GIS_RENDER_WORKSPACE) {
    for (const sample of JSON.parse(readFileSync(join(workspace, 'requests.json')))) {
      await send(style, sample.style)
      const result = await send(produce, sample.map)
      assert.deepEqual(result.map.thematic.classCounts, sample.counts)
      assert.equal(result.map.thematic.qaPixels, sample.qaPixels)
    }
  }
  await disable(production)
  await disable(styling)
  assert.deepEqual(names(), [])
  if (process.env.GIS_MAP_REPORT) write(process.env.GIS_MAP_REPORT, { ...report, afterUnload: names(), result: 'PASS' })
})
