/** Execute each statistical chart through the real tool registry and offline scientific sandbox. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import cases from './chart-cases.json' with { type: 'json' }

const tool = 'map.statistics.chart'
const formats = ['png', 'svg', 'pdf']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))

test('publishes four verified chart types across PNG, SVG and PDF via sci', { timeout: 180_000 }, async t => {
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
  const expectedCounts = [5, 5, 7, 5]
  for (const [index, job] of cases.entries()) {
    const type = job.chart.type
    const args = { ...job, formats, output: 'runs/' + type, memoryTierGiB: 1, stagingBytes: 32 * 2 ** 20 }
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
    assert.equal(metadata.title, job.title)
    assert.equal(metadata.xLabel, job.xLabel)
    assert.equal(metadata.yLabel, job.yLabel)
    assert.equal(metadata.inputSha256, receipt.inputSha256)
    assert.deepEqual(metadata.summary, receipt.summary)
    assert.equal(metadata.summary.n, expectedCounts[index])
    assert.deepEqual(receipt.outputs.map(file => file.format), formats)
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
    assert.deepEqual((await readdir(join(work, args.output))).sort(), ['chart.json', 'chart.pdf', 'chart.png', 'chart.svg', 'receipt.json'])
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
  assert.deepEqual((await readdir(scratch)).filter(name => /^(gis-map-statistics-|\.stage-)/u.test(name)), [])
  await ctx.fiber.dispose()
  assert.equal(ctx.tools?.schemas().some(entry => entry.name === tool) ?? false, false)
  ctx = undefined
})
