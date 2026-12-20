/** Execute each statistical chart through the real tool registry and offline scientific sandbox. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import cases from './chart-cases.json' with { type: 'json' }

const tool = 'map.statistics.chart'
const formats = ['png', 'svg', 'pdf']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))

test('publishes six verified charts and reads upstream artifacts through the offline sci sandbox', { timeout: 180_000 }, async t => {
  const lib = fileURLToPath(new URL('../lib', import.meta.url))
  await mkdir(lib, { recursive: true })
  const root = await mkdtemp(join(await realpath(lib), 'chart-test-'))
  const work = join(root, 'workspace')
  const scratch = join(root, 'scratch')
  const vars = { TMPDIR: scratch, GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: undefined }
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
  await mkdir(join(work, 'runs'), { recursive: true })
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
  assert.deepEqual(schema.parameters.properties.chart.oneOf.map(branch => branch.properties.type.const), cases.map(job => job.chart.type))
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
  async function render(args, count, sourceArtifact) {
    const type = args.source?.type ?? args.chart.type
    const result = await call(args)
    assert.equal(result.isError, false, JSON.stringify(result.content))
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

  const expectedCounts = [5, 5, 7, 5, 3, 4]
  for (const [index, job] of cases.entries()) {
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
  await ctx.fiber.dispose()
  assert.equal(ctx.tools?.schemas().some(entry => entry.name === tool) ?? false, false)
  ctx = undefined
})
