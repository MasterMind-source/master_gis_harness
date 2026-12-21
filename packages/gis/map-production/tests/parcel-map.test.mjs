/** First parcel-map deliverable through the native Loader, Tools and persisted Session. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '../../../boot/app-boot/lib/index.js'
import { WorkspaceFiles } from '../../../api/workspace-files/lib/index.js'
import { createAssistantMessage, createToolResultMessage } from '../../../llm/llm/lib/index.js'
import { compilePacks, compose } from '../../bundle-manifest/packs.mjs'
import { launcherPatch } from '../../bundle-manifest/compile.mjs'
import { copyStarterDataset } from '../lib/copy-starter.js'

const profileSource = JSON.parse(readFileSync(new URL('../../bundle-manifest/profiles.json', import.meta.url)))
const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('gis-pack-scenario-parcel-map delivers Chinese GPKG intersections and PNG in an engineering ZIP', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'parcel-map-'))
  const workspace = join(root, 'workspace')
  const previousBroker = process.env.GIS_RESOURCE_BROKER_DB
  process.env.GIS_RESOURCE_BROKER_DB = join(root, 'resources.sqlite')
  let ctx, writer
  t.after(async () => {
    try {
      try {
        await writer?.close()
      } finally {
        await ctx?.fiber.dispose()
      }
    } finally {
      if (previousBroker === undefined) delete process.env.GIS_RESOURCE_BROKER_DB
      else process.env.GIS_RESOURCE_BROKER_DB = previousBroker
      rmSync(root, { recursive: true, force: true })
    }
  })
  mkdirSync(workspace)
  copyStarterDataset(workspace)

  const selection = compose(compilePacks(profileSource.deferredRemote), ['gis-pack-scenario-parcel-map'])
  const patch = launcherPatch(selection)
  const ids = ['gis-vector-geometry', 'gis-vector-overlay', 'gis-map-production', 'gis-delivery-export']
  for (const tool of ['vector.buffer', 'vector.overlay.intersection', 'map.produce', 'gis.delivery.export']) {
    assert.ok(selection.tools.includes(tool), tool)
  }
  assert.ok(ids.every(id => selection.plugins.includes(id)))
  const bridge = patch.find(row => row.id === 'gis-context-bridge').config
  assert.equal(bridge.thematicActivation.pluginConfigs['gis-map-production'].cartography, true)
  const qgisPrefix = process.env.GIS_QGIS_PREFIX ?? '/usr'
  const versions = JSON.parse(execFileSync(python, ['-B', '-I', '-c', `
import json
from osgeo import gdal, ogr
from qgis.core import Qgis
print(json.dumps(dict(qgisVersion=Qgis.QGIS_VERSION, gdalVersion=gdal.VersionInfo('RELEASE_NAME'),
                      geosVersion='.'.join(str(f()) for f in (ogr.GetGEOSVersionMajor, ogr.GetGEOSVersionMinor, ogr.GetGEOSVersionMicro)))))
`], { encoding: 'utf8' }))
  const config = {
    'gis-vector-geometry': { python, workspaceRoot: workspace },
    'gis-vector-overlay': { python, workspaceRoot: workspace, qgisPrefix, ...versions },
    'gis-map-production': {
      python, trustedRoots: [workspace], qgisPrefix, qgisVersion: versions.qgisVersion,
      // Match the native map fixture's address-space budget for PyQGIS and CJK font loading.
      memoryBytes: 2 ** 31, cartography: true,
    },
    'gis-delivery-export': { python, workspaceRoot: workspace },
  }
  const row = (location, settings) => ({
    id: location.split('/').at(-1),
    name: new URL(`../../../${location}/lib/index.js`, import.meta.url).href,
    required: true,
    config: settings,
  })
  const services = [
    row('core/session'), row('session/session-projection'), row('core/system-prompt'), row('core/tools'),
    row('subprocess/subprocess-local'), row('core/tool-executor-native'),
    row('session/session-persistence-jsonl', { root: join(root, 'sessions'), compression: 'none' }),
    row('fs/fs-local', { cwd: workspace }),
    row('sandbox/sandbox-policy', { mode: 'workspace-write', workspaceRoot: workspace }),
    row('gis/map-atlas', { python, qgisPrefix, qgisVersion: versions.qgisVersion, trustedRoots: [workspace],
      maxFileBytes: 16 * 2 ** 20, maxOutputBytes: 16 * 2 ** 20, memoryBytes: 2 ** 31, timeoutMs: 30000 }),
  ]
  const resolution = new URL('.', import.meta.url).href
  const profile = join(root, 'cordis.yml')
  writeFileSync(profile, JSON.stringify([
    ...services,
    ...ids.map(id => row(`gis/${id.slice(4)}`, { ...profileSource.rows[id].config, ...config[id] })),
  ]))
  ctx = await boot('parcel-map', profile, undefined, c => {
    new WorkspaceFiles(c, { maxBytes: 65536, maxFileBytes: 16777216, maxLines: 100, maxEntries: 100 })
  }, resolution)
  assert.ok(ctx.tools.schemas().some(schema => schema.name === 'map.produce_cartography'))
  const session = ctx.sessions.create('parcel-map', { meta: { cwd: workspace } })
  const agent = { session, id: session.id, ctx }
  writer = await ctx.sessionPersistence.create(session.header)
  const flush = async () => {
    await ctx.sessions.flush(session)
    await writer.flush()
  }
  const append = (type, data, surface = false) =>
    session.append(type, data, surface ? { surfaceOp: 'append' } : undefined)
  append('turn/start', { turn: 1 })
  let step = 0
  const call = async (name, args) => {
    step++
    const id = `parcel-${step}`
    const argumentsJson = JSON.stringify(args)
    const requested = { type: 'tool-call', id, name, arguments: argumentsJson }
    const message = createAssistantMessage({ content: [requested], source: { provider: 'local', model: 'local' } })
    append('step/start', { turn: 1, step })
    append('assistant/message', {
      turn: 1, step, message,
      stream: [
        { type: 'tool-call-chunks', time0: 0, index: 0, id, name, dt: [], args: [argumentsJson] },
        { type: 'chunk', time: 0, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
      ],
    }, true)
    append('tool/call', { turn: 1, step, callId: id, name, arguments: argumentsJson })
    await flush()
    const { result } = (await ctx.tools.execute({
      agent, calls: [requested], signal: AbortSignal.timeout(60000),
    })).results[0]
    assert.equal(result.isError, false, `${name}: ${JSON.stringify(result.content)}`)
    assert.equal(result.value.callId, id)
    assert.equal(result.value.output.sha256, digest(readFileSync(join(workspace, result.value.output.path))))
    append('tool/result', {
      turn: 1, step, message: createToolResultMessage({ callId: id, isError: false, content: result.content }),
    }, true)
    append('step/end', { turn: 1, step })
    await flush()
    return result.value
  }
  const buffer = await call('vector.buffer', {
    input: 'parcel-map-starter/entrances.gpkg', layer: 'entrances', distance_m: 50, dissolve: false, output: 'buffers.gpkg',
  })
  const intersection = await call('vector.overlay.intersection', {
    input: buffer.output.path, layer: buffer.output.layer, overlay: 'parcel-map-starter/flood.gpkg',
    overlayLayer: 'flood', output: 'flood-exposure.gpkg',
  })
  assert.equal(intersection.output.count, 2)
  const title = '地块入口洪水风险图'
  const map = await call('map.produce', {
    title, raster: 'parcel-map-starter/dem.tif', style: 'parcel-map-starter/dem-style.json',
    overlay: intersection.output.path, overlayLayer: intersection.output.layer, output: 'flood-exposure.png',
  })
  assert.equal(map.tool, 'map.produce')
  assert.equal(map.map.title, title)
  assert.equal(map.map.overlay, true)
  assert.equal(map.map.crs, 'EPSG:32654')
  const zip = await call('gis.delivery.export', {
    mode: 'bundle-mixed-v1', path: intersection.output.path, callId: intersection.callId, mapCallId: map.callId,
    output: 'parcel-delivery.zip',
  })
  assert.equal(zip.version, 'bundle-mixed-v1')
  const coverage = 'parcel-map-starter/flood.gpkg'
  const coverageBytes = readFileSync(join(workspace, coverage))
  const layers = [{ id: 'flood', title: 'Flood zones', source: coverage, layerName: 'flood' }]
  const atlas = {
    coverageLayer: 'flood', pageName: '"风险等级"', crs: 'EPSG:32654',
    page: { width: 110, height: 85, dpi: 96 },
    main: { x: 5, y: 8, width: 100, height: 70, layers: ['flood'] },
    index: { x: 75, y: 12, width: 25, height: 20, layers: ['flood'], extent: [499800, 3949800, 500200, 3950200] },
    scale: { mode: 'margin', percent: 10 }, formats: ['png', 'geopdf'],
  }
  mkdirSync(join(workspace, 'runs'))
  for (const [tool, args] of [
    ['map.produce_cartography', { atlas, output: 'runs/production' }],
    ['map.atlas.export', { spec: atlas, output: 'runs/atlas' }],
  ]) {
    const result = await call(tool, { layers, ...args })
    assert.deepEqual(result.manifest.pages.map(page => page.pageName), ['高风险'])
    assert.equal(result.manifest.pages[0].files[1].file, 'page-001.geo.pdf')
  }
  assert.deepEqual(readFileSync(join(workspace, coverage)), coverageBytes)
  append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await flush()
  execFileSync(python, [
    '-B', '-I', fileURLToPath(new URL('read-parcel-map.py', import.meta.url)), intersection.callId, map.callId, zip.manifestSha256,
  ], { cwd: workspace, stdio: 'pipe' })
})
