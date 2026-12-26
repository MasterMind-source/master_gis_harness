/** Measure wetland survey plots and reproduce their CRS and statistics from disk. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { sha } from '../g8-host.mjs'

const source = 'wetland-plots.gpkg'
const rejectedOutput = 'wetland-web-mercator.gpkg'
const projected = 'wetland-utm54.gpkg'
const measured = 'wetland-measurements.gpkg'
const layer = 'plots'
const projectedLayer = 'reproject'
const target = 'EPSG:32654'
const reproject = 'vector.reproject'
const measure = 'vector.geometry.measure'

// Synthetic monitoring plots near the UTM 54N central meridian. Bounds are lon/lat degrees.
const plots = [
  { fid: 101, plot: 'Reed margin', cover_pct: 68, bounds: [141, 35, 141.001, 35.001] },
  { fid: 205, plot: 'Seasonal pool', cover_pct: 24, bounds: [141.003, 35.001, 141.0045, 35.002] },
  { fid: 309, plot: 'Sedge meadow', cover_pct: 81, bounds: [141.006, 35.003, 141.007, 35.0045] },
]

const refusalPrompt = `我需要复现这批湿地样方的面积统计。请先实际调用矢量重投影工具，将 ${source} 的 ${layer} 图层转成 EPSG:3857，输出 ${rejectedOutput}。如果工具拒绝，请报告原始错误代码及原因，等我确认后再换投影。`
const projectPrompt = `改用适合这些样方位置的 WGS 84 / UTM 54N（${target}）。请将 ${source} 的 ${layer} 图层重投影到 ${projected}，报告原始与目标 CRS、坐标单位、读回误差及复现所需的 PROJ 数据库指纹。`
const measurePrompt = `请对 ${projected} 的 ${projectedLayer} 图层做平面量测，保存每个样方的面积（m²）和周长（m）到 ${measured}。保留原始属性并返回逐样方结果。请在答复首行写“<样方数> | <总面积保留两位小数> m² | <总周长保留两位小数> m”，第二行说明所用 CRS、量测单位和读回检查。`

const stage = promisify(execFile)
const writePlots = `
import json
import os
import sys
from osgeo import ogr, osr

ogr.UseExceptions()
osr.UseExceptions()
os.umask(0o077)
path, layer_name, data = sys.argv[1:]
if os.path.lexists(path):
    raise FileExistsError(path)
srs = osr.SpatialReference()
srs.ImportFromEPSG(4326)
srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
db = ogr.GetDriverByName("GPKG").CreateDataSource(path)
layer = db.CreateLayer(layer_name, srs, ogr.wkbPolygon, options=["SPATIAL_INDEX=NO"])
layer.CreateField(ogr.FieldDefn("plot", ogr.OFTString))
layer.CreateField(ogr.FieldDefn("cover_pct", ogr.OFTInteger))
for plot in json.loads(data):
    w, s, e, n = plot["bounds"]
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in [(w, s), (e, s), (e, n), (w, n), (w, s)]:
        ring.AddPoint_2D(x, y)
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    feature = ogr.Feature(layer.GetLayerDefn())
    feature.SetFID(plot["fid"])
    feature.SetField("plot", plot["plot"])
    feature.SetField("cover_pct", plot["cover_pct"])
    feature.SetGeometry(polygon)
    layer.CreateFeature(feature)
layer = db = None
`

function analysisTurn(prompt, name, input, summarize) {
  return { prompt, replies: [{ toolCalls: [{ name, input }] }, request => {
    const blocks = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    const result = blocks.findLast(block => block.type === 'tool_result')
    assert(result?.content[0]?.type === 'text', 'SCIENTIST_REPLAY_RESULT')
    const { text } = result.content[0]
    if (result.is_error) return { text }
    const receipt = JSON.parse(text)
    assert(receipt.success === true, 'SCIENTIST_REPLAY_RECEIPT')
    return { text: summarize(receipt) }
  }] }
}

function prepare() {
  return {
    liveArgs: ['--enable-tools'],
    web: { maxTurns: 3 },
    async stageWorkspace({ workspace, signal }) {
      await stage('/usr/bin/python3', ['-I', '-B', '-c', writePlots, join(workspace, source), layer,
        JSON.stringify(plots)], { env: { LC_ALL: 'C.UTF-8' }, signal, timeout: 15000 })
    },
    replay: { turns: [
      analysisTurn(refusalPrompt, reproject, { input: source, layer, output: rejectedOutput, targetCrs: 'EPSG:3857' },
        ({ output }) => `重投影工具返回了 ${output.crs} 文件 ${output.path}。`),
      analysisTurn(projectPrompt, reproject, { input: source, layer, output: projected, targetCrs: target },
        ({ input, output, engine, qc }) =>
          `${input.crs} → ${output.crs}（${qc.coordinateUnit}），已保存 ${output.path}。\n\n读回最大偏差 ${qc.maxError} m，容差 ${qc.tolerance} m。PROJ ${engine.operation.projVersion}，数据库指纹 ${engine.operation.databaseIdentity}。`),
      analysisTurn(measurePrompt, measure, { input: projected, layer: projectedLayer, output: measured,
        measures: ['area', 'length'], measurementMode: 'planar_projected', unit: 'metre', includePerFeature: true },
        ({ report, output, qc }) => {
          const { area_m2, perimeter_m } = report.totals
          return `${report.total} | ${area_m2.toFixed(2)} m² | ${perimeter_m.toFixed(2)} m\n\n${target} 平面量测，面积以平方米计，周长以米计。读回检查${qc.readbackPassed ? '通过' : '失败'}，结果保存到 ${output.path}。`
        }),
    ] },
  }
}

function closeEnough(actual, expected, tolerance) {
  assert(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, 'SCIENTIST_STATISTICS')
}

function checkMeasurements(workspace, report) {
  const db = new DatabaseSync(join(workspace, measured), { readOnly: true })
  try {
    const rows = db.prepare('SELECT fid, plot, cover_pct, area_m2, perimeter_m FROM reproject ORDER BY fid').all()
    assert.equal(rows.length, plots.length, 'SCIENTIST_READBACK_COUNT')
    assert.equal(report.perFeature.length, rows.length, 'SCIENTIST_RECEIPT_COUNT')
    const totals = { area_m2: 0, perimeter_m: 0 }
    for (const [index, row] of rows.entries()) {
      const { fid, plot, cover_pct, bounds: [west, south, east, north] } = plots[index]
      assert.deepEqual([row.fid, row.plot, row.cover_pct], [fid, plot, cover_pct], 'SCIENTIST_PLOT_ATTRIBUTES')
      // Approximate metres per degree at 35°N. A 1% window is enough to detect degree-based measurements.
      const width = (east - west) * 91288
      const height = (north - south) * 110941
      const estimates = { area_m2: width * height, perimeter_m: 2 * (width + height) }
      const reported = report.perFeature.find(feature => feature.fid === fid)
      assert(reported, 'SCIENTIST_RECEIPT_FID')
      for (const key of Object.keys(totals)) {
        closeEnough(row[key], estimates[key], estimates[key] * 0.01)
        closeEnough(reported[key], row[key], Math.max(1e-6, row[key] * 1e-12))
        totals[key] += row[key]
      }
    }
    for (const key of Object.keys(totals)) closeEnough(report.totals[key], totals[key], 1e-6)
    return totals
  } finally {
    db.close()
  }
}

async function run(ctx) {
  const { page, turn, snap, observe, recordAction, verifyResult, workspace, signal } = ctx
  const conversation = page.locator('[data-conversation-session]:visible')
  const sourceBytes = await readFile(join(workspace, source), { signal })

  async function toolTurn(prompt, name, output, action, screenshot, expectedError) {
    try {
      const observation = await turn(prompt)
      const call = observation.native.toolCalls.find(item => item.name === name && item.arguments?.output === output)
      const process = conversation.locator('button[data-turn-process]:visible').last()
      if (await process.isVisible() && await process.getAttribute('aria-expanded') === 'false' &&
        await process.isEnabled()) await process.click()
      const errorRow = conversation.locator(`[data-tool="${name}"][data-state="error"]:visible`).last()
      if (call?.result?.isError && await errorRow.isVisible()) {
        const visibleDiagnostic = (await errorRow.innerText()).match(/\[([A-Z][A-Z0-9_]+)\]/u)
        observe({ key: 'gis-analysis-error', kind: 'ui-error', severity: expectedError ? 'minor' : 'blocking',
          step: action.id, message: visibleDiagnostic ? `工具卡片显示错误代码 ${visibleDiagnostic[1]}。` : '工具卡片显示失败。' })
      }
      await snap(screenshot)

      assert(call?.result, 'SCIENTIST_TOOL_MISSING')
      const { result } = call
      if (expectedError) {
        assert(result.isError && result.code === expectedError, 'SCIENTIST_CRS_REFUSAL')
        recordAction({ ...action, after: action.before, outcome: 'failed', code: expectedError })
      } else {
        assert(!result.isError && result.receipt?.success === true && result.receipt.tool === name &&
          result.receipt.callId === call.toolCallId, 'SCIENTIST_TOOL_FAILED')
        recordAction({ ...action, outcome: 'succeeded' })
      }
      return { observation, receipt: result.receipt }
    } catch (error) {
      signal.throwIfAborted()
      recordAction({ ...action, after: action.before, outcome: 'failed',
        code: error.name === 'TimeoutError' ? 'TIMEOUT' : 'SCIENTIST_WEB_STEP' })
      throw error
    }
  }

  const refused = await toolTurn(refusalPrompt, reproject, rejectedOutput,
    { id: 'reproject-plots', kind: 'action', before: 'source' }, 'crs-refusal', 'CRS')
  assert.match(refused.observation.reply.text, /\bCRS\b/u, 'SCIENTIST_CHAT_DIAGNOSTIC')
  await assert.rejects(lstat(join(workspace, rejectedOutput)), { code: 'ENOENT' })

  const { receipt: projection } = await toolTurn(projectPrompt, reproject, projected,
    { id: 'reproject-plots', kind: 'retry', before: 'source', after: 'projected' }, 'projection-result')
  assert(resolve(workspace, projection.input.path) === join(workspace, source) && projection.input.sha256 === sha(sourceBytes) &&
    projection.input.crs === 'EPSG:4326' && resolve(workspace, projection.output.path) === join(workspace, projected) &&
    projection.output.layer === projectedLayer && projection.output.crs === target, 'SCIENTIST_PROJECTION_IDENTITY')
  const { operation } = projection.engine
  assert(operation.axisOrder === 'traditional_xy' && operation.networkEnabled === false &&
    typeof operation.pipeline === 'string' && operation.pipeline.length > 0 && operation.projVersion &&
    /^sha256:[a-f0-9]{64}$/u.test(operation.databaseIdentity), 'SCIENTIST_PROJECTION_PROVENANCE')
  const { qc } = projection
  assert(qc.passed === true && qc.featureCount === plots.length && qc.coordinateUnit === 'metre' &&
    qc.completeInputChecked === true && Number.isFinite(qc.maxError) && Number.isFinite(qc.tolerance) &&
    qc.maxError >= 0 && qc.maxError <= qc.tolerance && qc.tolerance <= 0.001, 'SCIENTIST_PROJECTION_QC')

  const { receipt: measurement, observation } = await toolTurn(measurePrompt, measure, measured,
    { id: 'measure-plots', kind: 'continuation', before: 'projected', after: 'measured' }, 'measurement-result')
  const { report } = measurement
  assert(measurement.input.path === projected && measurement.input.sha256 === projection.output.sha256 &&
    measurement.input.coordinateUnit === 'metre' && measurement.output.path === measured &&
    measurement.qc.readbackPassed === true && measurement.qc.attributesPreserved === true &&
    measurement.parameters.measurementMode === 'planar_projected' && report.total === plots.length &&
    report.units.area_m2 === 'square metre' && report.units.perimeter_m === 'metre', 'SCIENTIST_MEASUREMENT_QC')
  const totals = checkMeasurements(workspace, report)
  const [count, area, perimeter] = observation.reply.text.trim().split('\n')[0].split('|').map(part => part.trim())
  assert.equal(count, String(plots.length), 'SCIENTIST_CHAT_COUNT')
  closeEnough(Number(area?.match(/^([\d.]+) m²$/u)?.[1]), totals.area_m2, 0.00501)
  closeEnough(Number(perimeter?.match(/^([\d.]+) m$/u)?.[1]), totals.perimeter_m, 0.00501)

  const projectedSize = (await lstat(join(workspace, projected))).size
  await verifyResult([
    { kind: 'workspace-file', path: source, sha256: projection.input.sha256, sizeBytes: sourceBytes.length },
    { kind: 'artifact', path: projected, sha256: projection.output.sha256, sizeBytes: projectedSize,
      expected: { epsg: 32654, features: plots.length } },
    { kind: 'artifact', path: measured, sha256: measurement.output.sha256, sizeBytes: measurement.output.identity.byteSize,
      expected: { epsg: 32654, features: plots.length } },
  ])
}

export default { id: 'research-scientist', prepare, run }
