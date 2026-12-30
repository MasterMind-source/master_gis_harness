/** Execute statistical charts through the real tool registry and offline sandboxes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { runStaged } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { chartData, chartTypes, matchesChartSummary, maxSamples } from '../src/chart-contract.ts'
import { sourceChart } from '../src/chart-source.ts'
import cases from './chart-cases.json' with { type: 'json' }

const tool = 'map.statistics.chart'
const formats = ['png', 'svg', 'pdf']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))

async function fixture(t, mode) {
  const lib = fileURLToPath(new URL('../lib', import.meta.url))
  await mkdir(lib, { recursive: true })
  const root = await mkdtemp(join(await realpath(lib), 'chart-test-'))
  const work = join(root, 'workspace')
  const scratch = join(root, 'scratch')
  const vars = { TMPDIR: scratch, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: mode }
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  const set = entries => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  let ctx
  t.after(async () => {
    try { await ctx?.fiber.dispose() }
    finally {
      set(previous)
      await rm(root, { recursive: true, force: true })
    }
  })
  await mkdir(scratch, { mode: 0o700 })
  await mkdir(work)
  if (mode === 'L1_OCI') await mkdir(join(work, 'runs'))
  set(vars)
  const source = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const profile = join(root, 'cordis.yml')
  const modules = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native', 'subprocess-local']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
  await writeFile(profile, JSON.stringify([
    ...modules,
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: work } },
    { id: 'map-statistics', name: source, entry: source, required: true, config: { workspaceRoot: work } },
  ]))
  ctx = await boot('gis-statistical-chart-test', profile, [], undefined, import.meta.url)
  const schema = ctx.tools.schemas().find(entry => entry.name === tool)
  assert.ok(schema)
  assert.deepEqual(cases.map(job => job.chart.type), chartTypes)
  assert.deepEqual(schema.parameters.properties.chart.oneOf.map(branch => branch.properties.type.const), chartTypes)
  assert.deepEqual(schema.parameters.properties.source.properties.type.enum, chartTypes)
  const session = ctx.sessions.create('chart-session', { meta: { cwd: work } })
  const agent = { id: session.id, session, ctx }
  let requestId = 0
  async function call(args) {
    const { results } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(45_000),
      calls: [{ type: 'tool-call', id: 'chart-' + ++requestId, name: tool, arguments: JSON.stringify(args) }],
    })
    assert.equal(results.length, 1)
    return results[0].result
  }
  async function dispose() {
    await ctx.fiber.dispose()
    assert.equal(ctx.tools?.schemas().some(entry => entry.name === tool) ?? false, false)
    ctx = undefined
  }
  return { work, root, scratch, call, dispose }
}

test('the offline sci image reports missing CJK glyphs without publishing a partial chart', async t => {
  const { work, call } = await fixture(t, 'L1_OCI')
  const result = await call({ title: '诊断', xLabel: '类别', yLabel: '值', formats: ['png'],
    chart: { type: 'bar', categories: ['A', 'B'], values: [1, 2] }, output: 'runs/cjk' })
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result.content), /CHART_FONT_REQUIRED.*Noto Sans CJK/u)
  assert.deepEqual(await readdir(join(work, 'runs')), [])
})

test('publishes all chart types and reads upstream artifacts through the offline sci sandbox', { timeout: 180_000 }, async t => {
  const { work, root, scratch, call, dispose } = await fixture(t, 'L1_OCI')
  async function render(args, count, sourceArtifact) {
    const type = args.source?.type ?? args.chart.type
    const result = await call(args)
    assert.equal(result.isError, false, `${type}: ${JSON.stringify(result.content)}`)
    const receipt = result.value
    assert.deepEqual(receipt, await json(join(work, receipt.receiptRef)))
    assert.equal(receipt.chartType, type)
    assert.deepEqual(receipt.renderer, { matplotlib: '3.10.8', backend: 'Agg', dpi: 300, image: 'gis-oci-sci:v9', network: 'none' })
    assert.deepEqual(receipt.qc, { status: 'PASSED', readbackPassed: true })
    const metadataBytes = await readFile(join(work, receipt.chartMetadata.path))
    assert.equal(metadataBytes.length, receipt.chartMetadata.sizeBytes)
    assert.equal(sha(metadataBytes), receipt.chartMetadata.sha256)
    const metadata = JSON.parse(metadataBytes)
    assert.equal(metadata.chartType, type)
    assert.equal(metadata.title, args.title)
    assert.equal(metadata.xLabel, args.xLabel)
    assert.equal(metadata.yLabel, args.yLabel)
    assert.equal(metadata.inputSha256, receipt.inputSha256)
    assert.deepEqual(metadata.summary, receipt.summary)
    assert.equal(metadata.summary.n, count)
    assert.deepEqual(metadata.sourceArtifact, sourceArtifact)
    assert.deepEqual(receipt.sourceArtifact, sourceArtifact)
    assert.deepEqual(receipt.outputs.map(file => file.format), args.formats)
    for (const [i, file] of receipt.outputs.entries()) {
      const bytes = await readFile(join(work, file.path))
      assert.ok(bytes.length > 8)
      assert.equal(bytes.length, file.sizeBytes)
      assert.equal(sha(bytes), file.sha256)
      assert.deepEqual(metadata.files[i], { format: file.format, sizeBytes: bytes.length, sha256: file.sha256 })
      if (file.format === 'png') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      if (file.format === 'svg') assert.match(bytes.toString('utf8', 0, 1024), /<svg\s/u)
      if (file.format === 'pdf') assert.equal(bytes.toString('ascii', 0, 5), '%PDF-')
    }
    assert.deepEqual((await readdir(join(work, args.output))).sort(),
      ['chart.json', ...args.formats.map(ext => 'chart.' + ext), 'receipt.json'].sort())
    return receipt
  }

  // The pinned SCI image can lack the CJK glyphs exercised by the native fixture.
  const ociCases = [
    ...cases.slice(0, 6),
    {
      title: 'Temperature by elevation', xLabel: 'Elevation (m)', yLabel: 'Temperature (°C)',
      chart: { type: 'line', series: cases[6].chart.series.map((series, i) => ({ ...series, name: ['Morning', 'Afternoon'][i] })) },
    },
    {
      title: 'District precipitation change', xLabel: 'District', yLabel: 'Change (mm)',
      chart: {
        type: 'bar', categories: ['East', 'West', 'South'],
        series: cases[7].chart.series.map((series, i) => ({ ...series, name: ['Spring', 'Autumn'][i] })),
      },
    },
    {
      title: 'Sampling site temperature', xLabel: 'Elevation (m)', yLabel: 'Temperature (°C)',
      chart: cases[8].chart,
    },
  ]
  const expectedCounts = [5, 5, 7, 5, 3, 4, 7, 6, 4]
  for (const [index, job] of ociCases.entries()) {
    const args = { ...job, formats, output: 'runs/' + job.chart.type, memoryTierGiB: 1, stagingBytes: 32 * 2 ** 20 }
    await render(args, expectedCounts[index])
  }
  const invalid = await call({ ...cases[0], formats: ['png', 'png'], output: 'runs/invalid' })
  assert.equal(invalid.isError, true)
  assert.match(JSON.stringify(invalid.content), /INVALID_CHART/u)
  const conflict = await call({ ...cases[0], formats: ['png'], output: 'runs/density_scatter' })
  assert.equal(conflict.isError, true)
  assert.match(JSON.stringify(conflict.content), /OUTPUT_CONFLICT/u)
  assert.deepEqual((await readdir(join(work, 'runs'))).sort(), cases.map(job => job.chart.type).sort())
  const single = await call({ ...cases[0], formats: ['pdf'], output: 'runs/single' })
  assert.equal(single.isError, false, JSON.stringify(single.content))
  assert.deepEqual(single.value.outputs.map(file => file.format), ['pdf'])
  assert.deepEqual((await readdir(join(work, 'runs/single'))).sort(), ['chart.json', 'chart.pdf', 'receipt.json'])

  await mkdir(join(work, 'runs/upstream'))
  async function artifact(file, contents) {
    const path = 'runs/upstream/' + file
    const bytes = Buffer.from(typeof contents === 'string' ? contents : JSON.stringify(contents))
    await writeFile(join(work, path), bytes)
    return { path, sha256: sha(bytes), sizeBytes: bytes.length }
  }
  const fit = await artifact('fitted.csv', 'id,fitted,residual\r\n"Site,""A""",12,1.5\r\n"Site\nB",14,-0.5\r\nC,17,0\r\n')
  const series = await artifact('summary.json', {
    schema_id: 'gis-harness/ndvi-series-result@1.0',
    dateCounts: [{ acquired: '2025-01-01T00:00:00Z', valid: 17 }, { acquired: '2025-02-01T00:00:00Z', valid: 22 }],
  })
  const validation = await artifact('residuals.json', {
    schema_id: 'regression-residuals/1', unit: 'K',
    records: [{ measured: 3, predicted: 4, residual: -1 }, { measured: 4, predicted: 5, residual: -1 }],
  })
  const attribution = await artifact('importances.json', {
    results: [{ ranking: [
      { feature: 'Elevation', gain: 0.9, uncertainty: 0.05 },
      { feature: 'Aspect', gain: 0.3, uncertainty: 0.02 },
    ] }],
  })
  const pdp = await artifact('pdp.json', {
    result: { ...cases[5].chart, estimate: cases[5].chart.average },
  })
  const label = { title: 'Upstream observations', xLabel: 'X', yLabel: 'Y', formats: ['svg'], memoryTierGiB: 1 }
  const upstream = (output, source) => ({ ...label, source, output: 'runs/' + output })
  const bridgedFit = await render(upstream('upstream-fit', {
    path: fit.path, sha256: fit.sha256, type: 'error_distribution',
  }), 3, fit)
  assert.equal(bridgedFit.summary.metrics.P50, 0)
  const bridgedTime = await render(upstream('upstream-series', {
    path: series.path, type: 'time_series', selector: ['dateCounts'],
    fields: { date: 'acquired', value: 'valid' }, options: { trend: true },
  }), 2, series)
  assert.deepEqual(bridgedTime.summary.groups, [{ name: 'Observations', n: 2 }])
  const bridgedValidation = await render(upstream('upstream-validation', {
    path: validation.path, sha256: validation.sha256, type: 'density_scatter',
    selector: ['records'], fields: { x: 'measured', y: 'predicted' },
  }), 2, validation)
  assert.equal(bridgedValidation.summary.metrics.Bias, 1)
  const bridgedImportance = await render(upstream('upstream-importance', {
    path: attribution.path, type: 'feature_importance', selector: ['results', 0, 'ranking'],
    fields: { name: 'feature', importance: 'gain', std: 'uncertainty' }, options: { method: 'Gain', top_k: 1 },
  }), 2, attribution)
  assert.deepEqual(bridgedImportance.summary, { n: 2, metrics: { displayedFeatures: 1 }, method: 'Gain' })
  await render(upstream('upstream-pdp', {
    path: pdp.path, type: 'pdp', selector: ['result'], fields: { average: 'estimate' },
  }), 4, pdp)

  const malformed = await artifact('malformed.csv', 'residual,extra\n1\n')
  const oversize = await artifact('oversize.json', '{}')
  await truncate(join(work, oversize.path), 8 * 2 ** 20 + 1)
  await mkdir(join(root, 'external'))
  const external = join(root, 'external/pdp.json')
  await writeFile(external, await readFile(join(work, pdp.path)))
  await symlink(external, join(work, 'runs/upstream/linked.json'))
  await symlink(join(root, 'external'), join(work, 'runs/upstream/linked'))
  await link(external, join(work, 'runs/upstream/shared.json'))
  for (const [source, code] of [
    [{ path: fit.path, sha256: '0'.repeat(64) }, /INPUT_CHANGED/u],
    [{ path: series.path, selector: ['absent'] }, /INVALID_CHART_SOURCE/u],
    [{ path: fit.path, fields: { residual: 'missing' } }, /INVALID_CHART_SOURCE/u],
    [{ path: malformed.path }, /INVALID_CHART_SOURCE/u],
    [{ path: oversize.path }, /BUDGET_EXCEEDED/u],
    [{ path: '../external/pdp.json' }, /INVALID_CHART/u],
    [{ path: external }, /INVALID_CHART/u],
    [{ path: 'runs/upstream/linked.json' }, /PATH_DENIED/u],
    [{ path: 'runs/upstream/linked/pdp.json' }, /PATH_DENIED/u],
    [{ path: 'runs/upstream/shared.json' }, /PATH_DENIED/u],
  ]) {
    const failure = await call(upstream('refused-source', { ...source, type: 'error_distribution' }))
    assert.equal(failure.isError, true, JSON.stringify(source))
    assert.match(JSON.stringify(failure.content), code)
  }
  const ambiguous = await call({ ...upstream('refused-source', { path: fit.path, type: 'error_distribution' }), chart: cases[0].chart })
  assert.equal(ambiguous.isError, true)
  assert.match(JSON.stringify(ambiguous.content), /INVALID_CHART/u)
  assert.ok(!(await readdir(join(work, 'runs'))).includes('refused-source'))
  assert.deepEqual((await readdir(scratch)).filter(name => /^(gis-map-statistics-|\.stage-)/u.test(name)), [])
  await dispose()
})

const native = { skip: process.platform !== 'linux', timeout: 90_000 }

test('L1_BWRAP creates runs and renders CJK series without SciPy, reserving SciPy for KDE', native, async t => {
  const { work, call } = await fixture(t, 'L1_BWRAP')
  assert.deepEqual(await readdir(work), [])
  const chart = {
    type: 'time_series',
    series: cases[1].chart.series.map((series, i) => ({ ...series, name: ['实测', '预测'][i] })),
  }
  const args = { chart, title: '月平均气温', xLabel: '日期', yLabel: '温度（℃）', formats: ['png', 'svg'], output: 'runs/cjk' }
  const result = await call(args)
  assert.equal(result.isError, false, JSON.stringify(result.content))
  const receipt = await json(join(work, 'runs/cjk/receipt.json'))
  assert.deepEqual(result.value, receipt)
  assert.match(receipt.renderer.matplotlib, /^3\.10\.\d+$/u)
  assert.deepEqual(receipt.renderer, {
    matplotlib: receipt.renderer.matplotlib, backend: 'Agg', dpi: 300, sandbox: 'L1_BWRAP', network: 'none',
  })
  assert.deepEqual(receipt.qc, { status: 'PASSED', readbackPassed: true })
  assert.deepEqual(receipt.summary, { n: 5, groups: [{ name: '实测', n: 3 }, { name: '预测', n: 2 }] })
  const svg = await readFile(join(work, 'runs/cjk/chart.svg'), 'utf8')
  for (const text of [args.title, args.xLabel, args.yLabel, '实测', '预测']) assert.ok(svg.includes(text), text)
  assert.match(svg, /Noto Sans CJK|Droid Sans Fallback/u)
  assert.doesNotMatch(svg, /<!DOCTYPE|<!ENTITY|<script/iu)
  const png = await readFile(join(work, 'runs/cjk/chart.png'))
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2580, 1500])
  assert.equal(sha(png), receipt.outputs[0].sha256)
  const kde = await call({ ...cases[3], formats: ['png'], output: 'runs/kde' })
  assert.equal(kde.isError, true)
  assert.match(JSON.stringify(kde.content), /CHART_SCIPY_REQUIRED.*KDE/u)
  assert.deepEqual(await readdir(join(work, 'runs')), ['cjk'])
})

test('L1_BWRAP renders ordinary CJK charts from CSV, JSON and GeoJSON snapshots', native, async t => {
  const { root, work, call } = await fixture(t, 'L1_BWRAP')
  const geoPath = new URL('./chart-samples.geojson', import.meta.url)
  const jobs = [
    {
      source: { type: 'line', path: 'elevation.csv', fields: { x: 'altitude', y: 'temperature' } },
      bytes: Buffer.from('altitude,temperature\n0,21\n100,19\n300,16\n500,12\n'),
      summary: { n: 4 },
    },
    {
      source: { type: 'bar', path: 'rain.json', selector: ['records'], fields: { category: 'district', value: 'delta', series: 'season' } },
      bytes: Buffer.from(JSON.stringify({ records: [
        { district: '东区', delta: 12, season: '春季' },
        { district: '西区', delta: 11, season: '秋季' },
        { district: '西区', delta: 9, season: '春季' },
        { district: '东区', delta: -5, season: '秋季' },
      ] })),
      summary: { n: 4, groups: [{ name: '春季', n: 2 }, { name: '秋季', n: 2 }] },
    },
    {
      source: { type: 'scatter', path: 'samples.geojson', fields: { x: '海拔', y: '气温', group: '地貌' } },
      bytes: await readFile(geoPath),
      summary: { n: 4, groups: [{ name: '平原', n: 2 }, { name: '山地', n: 2 }] },
    },
  ]
  for (const [i, { source, bytes, summary }] of jobs.entries()) {
    const { title, xLabel, yLabel } = cases[6 + i]
    const output = 'runs/' + source.type
    const sha256 = sha(bytes)
    await writeFile(join(work, source.path), bytes)
    const result = await call({ source: { ...source, sha256 }, title, xLabel, yLabel, formats: ['png', 'svg'], output })
    assert.equal(result.isError, false, JSON.stringify(result.content))
    const receipt = await json(join(work, output, 'receipt.json'))
    assert.deepEqual(result.value, receipt)
    assert.equal(receipt.renderer.sandbox, 'L1_BWRAP')
    assert.equal(receipt.renderer.network, 'none')
    assert.deepEqual(receipt.qc, { status: 'PASSED', readbackPassed: true })
    assert.deepEqual(receipt.summary, summary)
    assert.deepEqual(receipt.sourceArtifact, { path: source.path, sha256, sizeBytes: bytes.length })
    const svg = await readFile(join(work, output, 'chart.svg'), 'utf8')
    for (const text of [title, xLabel, yLabel, ...(summary.groups ?? []).map(group => group.name)]) assert.ok(svg.includes(text), text)
    assert.match(svg, /Noto Sans CJK|Droid Sans Fallback/u)
    assert.equal(sha(svg), receipt.outputs[1].sha256)
    assert.equal(sha(await readFile(join(work, output, 'chart.png'))), receipt.outputs[0].sha256)
  }
  assert.deepEqual(sourceChart(jobs[1].bytes, jobs[1].source), {
    type: 'bar', categories: ['东区', '西区'],
    series: [{ name: '春季', values: [12, 9] }, { name: '秋季', values: [-5, 11] }],
  })

  const external = join(root, 'samples.geojson')
  await writeFile(external, jobs[2].bytes)
  await symlink(external, join(work, 'linked.geojson'))
  await writeFile(join(work, 'oversize.geojson'), '{}')
  await truncate(join(work, 'oversize.geojson'), 8 * 2 ** 20 + 1)
  const { title, xLabel, yLabel } = cases[8]
  for (const [path, code] of [['linked.geojson', /PATH_DENIED/u], ['oversize.geojson', /BUDGET_EXCEEDED/u]]) {
    const result = await call({ source: { ...jobs[2].source, path }, title, xLabel, yLabel, formats: ['png'], output: 'runs/refused' })
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), code)
  }
  assert.deepEqual((await readdir(join(work, 'runs'))).sort(), ['bar', 'line', 'scatter'])
})

test('ordinary chart schemas and summaries require aligned finite data and distinct ordered groups', () => {
  const [line, bar, scatter] = cases.slice(-3).map(job => chartData.parse(job.chart))
  const lineGroups = [{ name: '上午', n: 4 }, { name: '下午', n: 3 }]
  const barGroups = [{ name: '春季', n: 3 }, { name: '秋季', n: 3 }]
  assert.equal(matchesChartSummary(line, { n: 7, groups: lineGroups }), true)
  assert.equal(matchesChartSummary(line, { n: 7, groups: lineGroups.toReversed() }), false)
  assert.equal(matchesChartSummary(bar, { n: 6, groups: barGroups }), true)
  assert.equal(matchesChartSummary(bar, { n: 6 }), false)
  assert.equal(matchesChartSummary(scatter, { n: 4 }), true)
  assert.equal(matchesChartSummary(scatter, { n: 4, metrics: {} }), false)
  const points = { name: 'A', x: [1], y: [2] }
  const longSeries = { name: 'A', x: Array(maxSamples / 2 + 1).fill(1), y: Array(maxSamples / 2 + 1).fill(2) }
  for (const chart of [
    { type: 'line', x: [1, 2], y: [3] },
    { type: 'line', x: [1], y: [2], series: [points] },
    { type: 'line', series: [longSeries, { ...longSeries, name: 'B' }] },
    { type: 'scatter', groups: [points, { ...points, name: ' A ' }] },
    { type: 'scatter', x: [1], y: [NaN] },
    { type: 'scatter', x: [Infinity], y: [1] },
    { type: 'scatter', x: [1], y: [2], trend: true },
    { type: 'bar', categories: ['A', ' A '], values: [1, 2] },
    { type: 'bar', categories: ['A', 'B'], series: [{ name: 'C', values: [1] }] },
  ]) assert.equal(chartData.safeParse(chart).success, false, chart.type)
  assert.deepEqual(chartData.parse({ type: 'bar', categories: ['A'], values: [-2] }),
    { type: 'bar', categories: ['A'], values: [-2] })
})

test('GeoJSON maps feature properties in source order and rejects invalid features or mapped values', () => {
  const collection = features => ({ type: 'FeatureCollection', features })
  const feature = properties => ({ type: 'Feature', geometry: null, properties })
  const source = { type: 'line', path: 'sample.GEOJSON', fields: { x: 'distance.m', y: 'depth' } }
  const bytes = value => Buffer.from(JSON.stringify(value))
  const valid = collection([feature({ 'distance.m': 2, depth: 4 }), feature({ 'distance.m': 1, depth: 3 })])
  assert.deepEqual(sourceChart(bytes({ data: valid }), { ...source, selector: ['data'] }), { type: 'line', x: [2, 1], y: [4, 3] })
  assert.deepEqual(sourceChart(bytes(valid), { type: 'error_distribution', path: 'sample.geojson', fields: { residual: 'depth' } }),
    { type: 'error_distribution', residuals: [4, 3] })
  for (const invalid of [
    valid.features,
    collection([]),
    collection(Array(maxSamples + 1).fill(feature({ 'distance.m': 2, depth: 4 }))),
    collection([{ type: 'Point', properties: { 'distance.m': 2, depth: 4 } }]),
    collection([feature(null)]),
    collection([feature([])]),
    collection([feature({ 'distance.m': 2, depth: 'NaN' })]),
    collection([feature({ 'distance.m': 2, depth: '4' })]),
    collection([feature({ 'distance.m': 2, depth: { value: 4 } })]),
    collection([...valid.features, feature({ 'distance.m': 3 })]),
  ]) assert.throws(() => sourceChart(bytes(invalid), source), /INVALID_CHART_SOURCE/u)
  for (const numeric of ['NaN', '1e999']) {
    const invalid = JSON.stringify(valid).replace('"depth":4', '"depth":' + numeric)
    assert.throws(() => sourceChart(Buffer.from(invalid), source), /INVALID_CHART_SOURCE/u)
  }
})

test('L1_BWRAP refuses a symlink in place of runs', native, async t => {
  const { root, work, call } = await fixture(t, 'L1_BWRAP')
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(work, 'runs'))
  const result = await call({ ...cases[0], formats: ['png'], output: 'runs/escape' })
  assert.equal(result.isError, true)
  assert.match(JSON.stringify(result.content), /PATH_DENIED/u)
  assert.deepEqual(await readdir(outside), [])
})

function pngChunk(name, data) {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write(name, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

test('L1_BWRAP independently rejects unsafe SVG, oversized, blank and truncated PNG files', native, async t => {
  const { work } = await fixture(t, 'L1_BWRAP')
  const worker = fileURLToPath(new URL('../src/chart-worker.py', import.meta.url))
  const verify = async (name, bytes) => {
    await writeFile(join(work, name), bytes)
    const stdout = await runStaged({
      worker, root: work, image: 'gis-oci-cpu', args: ['--verify'], stdoutBytes: 4096, outputBytes: 1024,
      stagingBytes: 32 * 2 ** 20,
    }, AbortSignal.timeout(15_000))
    return JSON.parse(stdout)
  }
  const svg = (extra = '', before = '') =>
    before + '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0L1 1"/>' + extra + '</svg>'
  assert.deepEqual(await verify('chart.svg', svg()), { 'chart.svg': sha(svg()) })
  for (const unsafe of [
    svg('<script>alert(1)</script>'), svg('<g onload="alert(1)"/>'),
    svg('<use href="https://example.invalid/map.svg"/>'), svg('<use xlink:href="file:///etc/passwd"/>'),
    svg('<use href="&#x68;ttps://example.invalid"/>'), svg('<path style="fill:url(https://example.invalid)"/>'),
    svg('<style>@import "https://example.invalid"</style>'), svg('', '<!DOCTYPE svg>'),
    svg('<text>&bad;</text>', '<!DOCTYPE svg [<!ENTITY bad "expanded">]>'),
  ]) assert.deepEqual(await verify('chart.svg', unsafe), { error: 'OUTPUT_QC_FAILED' }, unsafe)
  await rm(join(work, 'chart.svg'))
  const png = (width, height, pixels) => {
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width)
    header.writeUInt32BE(height, 4)
    header.set([8, 6], 8)
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))])
  }
  const pixels = Buffer.alloc(64 * (1 + 64 * 4))
  const blank = png(64, 64, pixels)
  for (let x = 0; x < 64; x++) pixels[4 * (x + 1)] = 255
  const visible = png(64, 64, pixels)
  assert.deepEqual(await verify('chart.png', visible), { 'chart.png': sha(visible) })
  for (const invalid of [blank, visible.subarray(0, -1), png(4096, 4096, pixels), png(0xffffffff, 1, pixels)]) {
    assert.deepEqual(await verify('chart.png', invalid), { error: 'OUTPUT_QC_FAILED' })
  }
})

test('read-back checks series order, non-null counts, methods and metrics against the input', () => {
  const groups = [{ name: 'Observed', n: 3 }, { name: 'Modeled', n: 2 }]
  const matches = summary => matchesChartSummary(cases[1].chart, summary)
  assert.equal(matches({ n: 5, groups }), true)
  assert.equal(matches({ n: 5, groups: groups.toReversed() }), false)
  assert.equal(matches({ n: 6, groups: [{ name: 'Observed', n: 4 }, groups[1]] }), false)
  assert.equal(matches({ n: 5, groups, method: 'other' }), false)
  assert.equal(matchesChartSummary(cases[4].chart, { n: 3, method: 'Permutation', metrics: { displayedFeatures: 3 } }), false)
})
