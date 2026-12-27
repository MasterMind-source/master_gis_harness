/** Produce a creek access map and independently reopen the spatial data, map and delivery bundle. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { sha } from '../g8-host.mjs'

const source = 'creek-access.gpkg'
const layer = 'entrances'
const raster = 'creek-depth.tif'
const style = 'creek-depth-style.json'
const buffered = 'creek-access-buffers.gpkg'
const mapFile = 'creek-access-map.png'
const archive = 'creek-access-delivery.zip'
const title = 'Creek access and modeled flood depth'
const crs = 'EPSG:32618'
const distance = 50
const sites = [
  [101, 'North footbridge', 327180, 4315170],
  [205, 'Boat launch', 327245, 4315050],
  [309, 'Mill trailhead', 327325, 4314930],
]
const inspect = 'dataset.schema_validate'
const buffer = 'vector.buffer'
const render = 'map.produce'
const deliver = 'gis.delivery.export'
const inspectPrompt = `请检查工作区里的 ${source}，确认 ${layer} 图层是 ${crs} 点图层且每个入口都有 site 名称。请使用数据集结构核验工具，报告检查状态与入口数。`
const bufferPrompt = `请为 ${source} 的 ${layer} 图层生成 ${distance} 米的独立缓冲区，保留入口属性，不融合，保存至 ${buffered}。`
const mapPrompt = `请用 ${raster} 和 ${style} 制图，将 ${buffered} 中的 ${layer} 图层叠加在水深栅格上。地图标题用 “${title}”，保存至 ${mapFile}。`
const deliveryPrompt = `请用 GIS 交付导出工具的 bundle-mixed-v1 模式，将刚才生成的 ${buffered} 和 ${mapFile} 一起打包到 ${archive}。请使用这两个文件的真实生产调用 ID，返回交付文件和包内清单。`

const stage = promisify(execFile)
const packCompiler = fileURLToPath(new URL('../../../packages/gis/bundle-manifest/compile.mjs', import.meta.url))
// Synthetic trail entrances and a 10 m grid of modelled flood depth in metres.
const writeInputs = `
import json
import os
import struct
import sys
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()
os.umask(0o077)
points, depth, features = sys.argv[1:]
for path in (points, depth):
    if os.path.lexists(path):
        raise FileExistsError(path)
srs = osr.SpatialReference()
srs.ImportFromEPSG(32618)
db = ogr.GetDriverByName('GPKG').CreateDataSource(points)
layer = db.CreateLayer('entrances', srs, ogr.wkbPoint, options=['SPATIAL_INDEX=NO'])
layer.CreateField(ogr.FieldDefn('site', ogr.OFTString))
for fid, name, x, y in json.loads(features):
    point = ogr.Geometry(ogr.wkbPoint)
    point.AddPoint_2D(x, y)
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetFID(fid)
    feature.SetField('site', name)
    feature.SetGeometry(point)
    layer.CreateFeature(feature)
layer = db = None

width, height = 48, 36
grid = gdal.GetDriverByName('GTiff').Create(depth, width, height, 1, gdal.GDT_Float32)
grid.SetSpatialRef(srs)
grid.SetGeoTransform((327000, 10, 0, 4315240, 0, -10))
band = grid.GetRasterBand(1)
band.SetNoDataValue(-9999)
values = [max(0, 2.4 - 0.16 * abs(col - (13 + row * 0.42)))
          for row in range(height) for col in range(width)]
band.WriteRaster(0, 0, width, height, struct.pack('=' + 'f' * len(values), *values))
band = grid = None
`

function latestResult(request) {
  const result = request.messages.flatMap(message => message.content).findLast(block => block.type === 'tool_result')
  assert(result?.content[0]?.type === 'text', 'PIPELINE_REPLAY_RESULT')
  return result
}

function analysisTurn(prompt, toolCall, summarize) {
  const replies = []
  if (toolCall.name === render) {
    replies.push({ toolCalls: [{ name: 'gis_set_active_tools', input: { names: [render] } }] }, request => {
      const result = latestResult(request)
      assert(!result.is_error, 'PIPELINE_ACTIVATION_FAILED')
      assert.deepEqual(JSON.parse(result.content[0].text), { status: 'STAGED', active: [render] }, 'PIPELINE_ACTIVATION')
      return { toolCalls: [toolCall] }
    })
  } else replies.push(typeof toolCall === 'function' ? toolCall : { toolCalls: [toolCall] })
  replies.push(request => {
    const result = latestResult(request)
    const { text } = result.content[0]
    if (result.is_error) return { text }
    const receipt = JSON.parse(text)
    assert(receipt.success === true, 'PIPELINE_REPLAY_RECEIPT')
    return { text: summarize(receipt) }
  })
  return { prompt, replies }
}

async function prepare({ mode, root, signal }) {
  let bufferCallId, mapCallId
  let packPatch
  if (mode === 'offline') {
    packPatch = join(root, 'cartography-pack.yml')
    const { stdout } = await stage(process.execPath, [packCompiler, '--patch', 'gis-pack-cartography-pro'],
      { env: {}, signal, timeout: 15000 })
    await writeFile(packPatch, stdout, { flag: 'wx', mode: 0o600, signal })
  }
  return {
    liveArgs: ['--enable-tools', '--pack', 'cartography-pro'],
    web: { maxTurns: 4 },
    async stageWorkspace({ workspace, signal }) {
      await stage('/usr/bin/python3', ['-I', '-B', '-c', writeInputs, join(workspace, source), join(workspace, raster),
        JSON.stringify(sites)], { env: { LC_ALL: 'C.UTF-8' }, signal, timeout: 15000 })
      await writeFile(join(workspace, style), JSON.stringify({
        schemaVersion: 1, breaks: [0.25, 1.25], labels: ['0–0.25 m', '0.25–1.25 m', 'Over 1.25 m'],
        colors: ['#e9f2e5', '#81b7d2', '#255784'], noData: { label: 'No data', color: '#ffffff' },
      }) + '\n', { flag: 'wx', mode: 0o600, signal })
    },
    replay: { packPatch, turns: [
      analysisTurn(inspectPrompt, { name: inspect, input: { input: source, layer,
        schema: { crs, geometryType: 'Point', requiredFields: [{ name: 'site', type: 'string', nullable: false }] } } },
      ({ schemaReport, validationStatus }) => `结构检查状态为 ${validationStatus}，检查了 ${schemaReport.checkedFeatures} 个入口。`),
      analysisTurn(bufferPrompt, { name: buffer, input: { input: source, layer, output: buffered,
        distance_m: distance, dissolve: false } }, ({ callId, output }) => {
        bufferCallId = callId
        return `已保存 ${output.count} 个独立缓冲区到 ${output.path}。`
      }),
      analysisTurn(mapPrompt, { name: render, input: { raster, style, title, overlay: buffered,
        overlayLayer: layer, output: mapFile } }, ({ callId, output, map }) => {
        mapCallId = callId
        return `已生成 ${map.width}×${map.height} 水深与入口缓冲区地图 ${output.path}。`
      }),
      analysisTurn(deliveryPrompt, () => {
        assert(bufferCallId && mapCallId, 'PIPELINE_REPLAY_PRODUCERS')
        return { toolCalls: [{ name: deliver, input: { mode: 'bundle-mixed-v1', path: buffered, callId: bufferCallId,
          mapCallId, output: archive } }] }
      }, ({ output, members, manifest }) => `交付包 ${output.path} 包含 ${[...members, manifest].map(member => member.packagePath).join('、')}。`),
    ] },
  }
}

function artifact({ path, sha256, sizeBytes }, expected) {
  return { kind: 'artifact', path, sha256, sizeBytes, expected }
}

// map.produce reads an online SQLite backup. Reopen the same source and check both byte identities.
async function verifyOverlay(workspace, output, map, signal) {
  const name = 'overlay.gpkg'
  const inputBytes = output.identity.byteSize
  const overlay = map.inputs.find(input => input.path === buffered)
  await withSandbox({ root: workspace, worker: join(import.meta.dirname, '../readback.py'),
    inputs: [{ path: buffered, name, maxBytes: inputBytes }], inputBytes, outputBytes: 2 ** 20, stdoutBytes: 2 ** 20,
  }, signal, async ({ inputs }) => {
    const snapshot = inputs[name]
    assert(snapshot.sourceSha256 === output.sha256 && snapshot.sha256 === overlay?.sha256 &&
      snapshot.bytes === overlay.sizeBytes, 'PIPELINE_MAP_OVERLAY')
  })
}

async function run(ctx) {
  const { page, turn, snap, observe, recordAction, verifyResult, workspace, signal } = ctx
  const conversation = page.locator('[data-conversation-session]:visible')
  const column = page.locator('[data-rightbar-col]')
  const preview = column.getByTestId('gis-preview').filter({ visible: true })
  const file = name => column.locator('[data-files-entry="file"]:visible').getByRole('button', { name, exact: true })
  const sourceBytes = await readFile(join(workspace, source), { signal })
  let state = 'workspace'

  async function step(id, after, work, kind = 'action') {
    try {
      const result = await work()
      recordAction({ id, kind, before: state, after, outcome: 'succeeded' })
      state = after
      return result
    } catch (error) {
      signal.throwIfAborted()
      const alert = preview.getByRole('alert').or(conversation.getByRole('alert')).filter({ visible: true }).first()
      if (await alert.isVisible()) {
        const message = (await alert.innerText()).trim().slice(0, 300)
        if (message) observe({ key: 'workbench-alert', kind: 'ui-error', severity: 'blocking', step: id, message })
      }
      recordAction({ id, kind, before: state, after: state, outcome: 'failed',
        code: error.name === 'TimeoutError' ? 'TIMEOUT' : 'PIPELINE_WEB_STEP' })
      throw error
    }
  }

  async function showFiles() {
    const expand = page.locator('[data-sidebar-right-expand]:visible')
    if (await expand.isVisible()) await expand.click()
    const guide = column.locator('[data-sidebar-right-guide-entry="files"]:visible')
    if (await guide.isVisible()) await guide.click()
    // The closable dock tab also includes its close button in the accessible name.
    const files = column.locator('[data-files-page]:visible')
    if (!await files.isVisible()) await column.getByRole('tab').getByText(/^(文件|Files)$/u).click()
    await files.waitFor()
  }

  async function toolTurn(prompt, name, matches) {
    const observation = await turn(prompt)
    const call = observation.native.toolCalls.find(item => item.name === name && matches(item.arguments))
    assert(call?.result, 'PIPELINE_TOOL_MISSING')
    const { result } = call
    if (result.isError) {
      const process = conversation.locator('button[data-turn-process]:visible').last()
      if (await process.isVisible() && await process.isEnabled() && await process.getAttribute('aria-expanded') === 'false') {
        await process.click()
      }
      const row = conversation.locator(`[data-tool="${name}"][data-state="error"]:visible`).last()
      if (await row.isVisible()) observe({ key: 'gis-pipeline-error', kind: 'ui-error', severity: 'blocking',
        step: name, message: '工具卡片显示失败。' })
    }
    const receipt = result.receipt
    assert(!result.isError && receipt?.success === true && receipt.tool === name &&
      receipt.callId === call.toolCallId && receipt.sessionId === observation.reply.sessionId, 'PIPELINE_TOOL_FAILED')
    return receipt
  }

  await step('open-source', 'source-preview', async () => {
    await showFiles()
    await file(source).click()
    await preview.getByTestId('gis-map-stage').locator('canvas').waitFor()
    assert.equal((await preview.getByTestId('gis-crs-badge').innerText()).trim(), crs, 'PIPELINE_PREVIEW_CRS')
    const table = preview.getByTestId('gis-attribute-table')
    for (const [fid, name] of sites) assert.match(await table.getByTestId('gis-attr-row-' + fid).innerText(), new RegExp(name, 'u'))
    if (await table.locator('..').evaluate(el => el.scrollWidth > el.clientWidth) &&
        !await preview.getByTestId('gis-attribute-scroll-hint').isVisible()) {
      observe({ key: 'attribute-table-scroll', kind: 'missing-hint', severity: 'minor',
        step: 'Inspect creek access points', message: '查看全部入口属性需要横向滚动表格。' })
    }
    await snap('source-preview')
  })

  const schema = await step('inspect-source', 'source-checked',
    () => toolTurn(inspectPrompt, inspect, args => args?.input === source && args.layer === layer), 'continuation')
  assert(schema.validationStatus === 'passed' && schema.source.sha256 === sha(sourceBytes) &&
    schema.schemaReport.checkedFeatures === sites.length, 'PIPELINE_INPUT_SCHEMA')

  const zones = await step('buffer-entrances', 'buffered',
    () => toolTurn(bufferPrompt, buffer, args => args?.output === buffered), 'continuation')
  assert(zones.input.sha256 === schema.source.sha256 && zones.output.path === buffered && zones.output.layer === layer &&
    zones.output.count === sites.length && zones.output.crsAuthority === crs && zones.parameters.distance_m === distance &&
    zones.report.dissolved === false && zones.qc.readbackPassed && zones.qc.attributesPreserved, 'PIPELINE_BUFFER_QC')

  const map = await step('render-map', 'rendered',
    () => toolTurn(mapPrompt, render, args => args?.output === mapFile), 'continuation')
  assert(map.output.path === mapFile && map.map.title === title && map.map.crs === crs && map.map.overlay &&
    map.qc.sourceMatch && map.qc.readbackPassed, 'PIPELINE_MAP_QC')
  await verifyOverlay(workspace, zones.output, map, signal)

  const bundle = await step('package-delivery', 'packaged', () => toolTurn(deliveryPrompt, deliver,
    args => args?.output === archive && args.callId === zones.callId && args.mapCallId === map.callId), 'continuation')
  const members = ['data/source.gpkg', 'map/map.png', 'report.json', 'MANIFEST_SHA256.json']
  assert(bundle.output.path === archive && bundle.version === 'bundle-mixed-v1' && bundle.qc.readbackPassed,
    'PIPELINE_DELIVERY_QC')
  assert.deepEqual([...bundle.members, bundle.manifest].map(member => member.packagePath), members, 'PIPELINE_DELIVERY_MEMBERS')
  assert.deepEqual(bundle.members.slice(0, 2).map(member => member.sha256),
    [zones.output.sha256, map.output.sha256], 'PIPELINE_DELIVERY_SOURCES')

  await step('find-delivery', 'delivery-visible', async () => {
    await showFiles()
    try {
      await file(archive).waitFor({ timeout: 3000 })
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error
      await column.locator('[data-files-reload]:visible').click()
      await file(archive).waitFor()
      observe({ key: 'delivery-file-refresh', kind: 'missing-hint', severity: 'minor',
        step: 'Find delivery in Files', message: '交付工具完成后，文件列表经手动刷新才显示 ZIP。' })
    }
    await file(archive).scrollIntoViewIfNeeded()
    await snap('delivery-files')
  })
  await step('open-map', 'map-preview', async () => {
    await file(mapFile).click()
    const image = column.getByTestId('gis-thumbnail').or(column.locator('[data-image-preview] img')).filter({ visible: true })
    await image.waitFor()
    await image.evaluate(el => el.decode())
    const [width, height] = await image.evaluate(el => [el.naturalWidth, el.naturalHeight])
    assert(width > 0 && height > 0 && Math.abs(width - 1.5 * height) <= 1, 'PIPELINE_MAP_PREVIEW')
    await snap('delivery-map')
  })

  const { identity: { byteSize }, ...output } = zones.output
  const xs = sites.map(site => site[2])
  const ys = sites.map(site => site[3])
  await verifyResult([
    artifact({ ...output, sizeBytes: byteSize }, { features: sites.length, epsg: 32618,
      bounds: [Math.min(...xs) - distance, Math.min(...ys) - distance, Math.max(...xs) + distance, Math.max(...ys) + distance] }),
    ...sites.map(([fid, site]) => ({ kind: 'sqlite', path: 'work/' + buffered, table: layer, where: { fid }, expected: { site } })),
    artifact(map.output, { width: 1260, height: 840, nonempty: true }),
    artifact(bundle.output, { members, memberCount: members.length, membersTruncated: false,
      bytes: byteSize, digests: [zones.output.sha256, map.output.sha256, bundle.members[2].sha256] }),
  ])
}

export default { id: 'e2e-pipeline', prepare, run }
