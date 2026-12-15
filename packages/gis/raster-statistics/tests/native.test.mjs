/** Real DSH Host/ToolsService execution against GDAL and OGR/GEOS. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'

const entry = import.meta.resolve('@deepseek-ai/dsh-gis-raster-statistics')
const schemas = JSON.parse(await readFile(new URL('./model-schema.snapshot.json', import.meta.url), 'utf8'))

const python = process.env.GIS_TEST_PYTHON || '/usr/bin/python3.14'
const fixture = new URL('./fixture.py', import.meta.url)
const hash = data => createHash('sha256').update(data).digest('hex')

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'gis-raster-statistics-native-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(Native)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(Sessions)
    await ctx.plugin(Projections)
    await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: root })
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    const id = 'gis-raster-statistics'
    const config = {
      python, trustedRoots: [root], maxFileBytes: 16777216, maxCells: 262144, maxZones: 256,
      maxComparisons: 1000000, maxOutputBytes: 1048576, memoryBytes: 2147483648, timeoutMs: 30000,
    }
    const load = async (row = { id, name: entry, config }) => {
      await ctx.loader.root.update([row])
      await ctx.loader.await()
      await ctx.loader.resolve(id).fiber.await()
    }
    const unload = async () => {
      await ctx.loader.update(id, { disabled: true })
      await ctx.loader.root.update([])
      await ctx.loader.await()
    }
    const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
    const agent = { id: session.id, session, ctx }
    let ordinal = 0
    const call = async (name, args, signal = new AbortController().signal) => {
      const id = `native-${++ordinal}`
      const result = (await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], signal, agent,
      })).results[0].result
      return { id, result }
    }
    return { root, ctx, load, unload, call, session, async close() { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) } }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

const zonalArgs = {
  raster: 'input.tif', zones: 'zones.gpkg', zoneLayer: 'zones', zoneIdField: 'zone_id', bands: [1], output: 'zonal.json',
  statistics: ['count', 'valid_area', 'sum', 'mean', 'min', 'max'], weighting: 'COVERAGE_FRACTION',
  boundaryRule: 'EXACT_COVERAGE', nodataPolicy: 'EXCLUDE_DECLARED_NODATA_AND_MASK',
}

test('native executor links statistics and point sampling in one Session', { timeout: 60000 }, async () => {
  const s = await setup()
  try {
    await s.load()
    execFileSync(python, ['-I', '-B', fixture.pathname, s.root], { timeout: 30000 })
    assert.deepEqual(s.ctx.tools.schemas().map(schema => schema.name).sort(), ['raster.band_statistics', 'raster.sample_points', 'raster.zonal_statistics'])
    const sourceHash = hash(await readFile(join(s.root, 'input.tif')))
    const band = await s.call('raster.band_statistics', { input: 'input.tif', output: 'band.json', bands: [1] })
    assert.equal(band.result.isError, false, JSON.stringify(band.result))
    assert.equal(band.result.value.source.path, 'input.tif')
    assert.equal(band.result.value.source.sha256, sourceHash)
    assert.deepEqual(band.result.value.results[0], { band: 1, totalCount: 4, validCount: 3, invalidCount: 1, sum: 6, mean: 2, min: 1, max: 3, status: 'OK' })
    assert.equal(band.result.value.output.sha256, hash(await readFile(join(s.root, 'band.json'))))

    const zonal = await s.call('raster.zonal_statistics', zonalArgs)
    assert.equal(zonal.result.isError, false, JSON.stringify(zonal.result))
    const row = zonal.result.value.results[0]
    assert.equal(row.zoneId, 'zone-a')
    assert.equal(row.count, 2)
    assert.ok(Math.abs(row.weightedCount - 1.5) < 1e-12)
    assert.ok(Math.abs(row.sum - 2) < 1e-12)
    assert.ok(Math.abs(row.mean - (4 / 3)) < 1e-12)
    assert.equal(zonal.result.value.output.sha256, hash(await readFile(join(s.root, 'zonal.json'))))
    assert.equal(zonal.result.value.sessionId, s.session.id)

    const extended = await s.call('raster.band_statistics', {
      input: 'input.tif', output: 'stats.json', bands: [1], mask: 'input.tif',
      distribution: { ddof: 1, method: 'linear', breaks: [2], quantiles: [0.25] },
    })
    assert.equal(extended.result.isError, false, JSON.stringify(extended.result))
    assert.deepEqual(extended.result.value.results[0].distribution.classAreas, [1, 2])

    await writeFile(join(s.root, 'points.csv'), 'id,x,y\n10,0.00001,0.00001\n9,0,0.00001\n')
    const args = {
      raster: 'input.tif', output: 'samples.json', bands: [1], table: 'points.csv',
      datasetRole: 'training', encoding: 'UTF-8', tableEpsg: 4326, axisOrder: 'lon_lat',
      columns: { id: 'id', longitude: 'x', latitude: 'y' },
    }
    const sample = await s.call('raster.sample_points', args)
    assert.equal(sample.result.isError, false, JSON.stringify(sample.result))
    const data = await readFile(join(s.root, args.output))
    assert.equal(sample.result.value.sessionId, s.session.id)
    assert.equal(sample.result.value.callId, sample.id)
    assert.equal(sample.result.value.summary.rows, 2)
    assert.deepEqual(sample.result.value.output, { path: args.output, sha256: hash(data), sizeBytes: data.length })
    assert.deepEqual(JSON.parse(data).records.map(r => [r.original_id, r.bands[0].value]), [['10', 2], ['9', 1]])
    assert.doesNotMatch(JSON.stringify(sample.result), /original_id|measured_value/)
    const duplicate = await s.call('raster.sample_points', args)
    assert.equal(duplicate.result.isError, true)
    assert.match(JSON.stringify(duplicate.result), /OUTPUT_EXISTS/)
    assert.deepEqual(await readFile(join(s.root, args.output)), data)
    for (const extra of [{ points: [[1, 2]] }, { table: '../points.csv' }, { datasetRole: '字'.repeat(22000) }]) {
      const attempt = await s.call('raster.sample_points', { ...args, output: 'rejected.json', ...extra })
      assert.equal(attempt.result.isError, true)
      await assert.rejects(access(join(s.root, 'rejected.json')))
    }
    const denied = await s.call('raster.band_statistics', { input: '../input.tif', output: 'denied.json', bands: [1] })
    assert.equal(denied.result.isError, true)
    await assert.rejects(access(join(s.root, 'denied.json')))
    if (process.env.GIS_RASTER_STATISTICS_EVIDENCE) {
      await writeFile(join(process.env.GIS_RASTER_STATISTICS_EVIDENCE, 'native-host.json'), JSON.stringify({
        entry, schemas: s.ctx.tools.schemas(), sourceHash, sample: sample.result.value, duplicate: duplicate.result, band: band.result.value, zonal: zonal.result.value,
      }, null, 2) + '\n')
    }
  } finally {
    await s.close()
  }
})

test('model-visible schema snapshot and Loader rollback on a third-tool conflict, unload and reload', async () => {
  const s = await setup()
  const profiles = []
  try {
    const remove = s.ctx.tools.register({
      name: 'raster.sample_points', description: 'Reserved test name', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'reserved',
    })
    await assert.rejects(s.load(), /sample_points/)
    assert.deepEqual(s.ctx.tools.schemas().map(tool => tool.name), ['raster.sample_points'])
    await s.unload()
    remove()
    for (const group of ['b', 'c']) {
      let row
      if (process.env.GIS_STATISTICS_OVERLAYS) {
        const overlay = join(process.env.GIS_STATISTICS_OVERLAYS, 'group_' + group + '.overlay.yml')
        row = JSON.parse(await readFile(overlay, 'utf8'))[0].insert.find(item => item.id === 'gis-raster-statistics')
        assert.equal(import.meta.resolve(row.name), entry)
        profiles.push(row)
      }
      await s.load(row)
      assert.equal(s.ctx.tools.schemas().length, 3)
      assert.deepEqual(JSON.parse(JSON.stringify(s.ctx.tools.schemas())), schemas)
      await s.unload()
      assert.deepEqual(s.ctx.tools.schemas(), [])
    }
    if (process.env.GIS_RASTER_STATISTICS_EVIDENCE) {
      await writeFile(join(process.env.GIS_RASTER_STATISTICS_EVIDENCE, 'loader.json'),
        JSON.stringify({ entry, profiles, rollback: true, afterUnload: s.ctx.tools.schemas() }, null, 2) + '\n')
    }
  } finally {
    await s.close()
  }
})

const sceneManifest = process.env.GIS_STATISTICS_SCENES
if (sceneManifest) {
  test('full-resolution Taihu and QuickBird statistics with independent point and distribution readback', { timeout: 180000 }, async () => {
    const { inputs, config, evidence } = JSON.parse(await readFile(sceneManifest, 'utf8'))
    const s = await setup()
    try {
      for (const [name, path] of Object.entries(inputs)) await copyFile(path, join(s.root, name))
      await s.load({ id: 'gis-raster-statistics', name: entry, config: { ...config, trustedRoots: [s.root] } })
      const calls = []
      const run = async (tool, args) => {
        const start = performance.now()
        const { id, result } = await s.call(tool, args)
        assert.equal(result.isError, false, JSON.stringify(result))
        assert.equal(result.value.sessionId, s.session.id)
        assert.equal(result.value.callId, id)
        const file = join(s.root, args.output)
        assert.equal(result.value.output.sha256, hash(await readFile(file)))
        calls.push({ elapsedMs: performance.now() - start, receipt: result.value })
        await copyFile(file, join(evidence, args.output))
      }
      for (const [datasetRole, table, latitude, measured] of [
        ['training', '反演点.txt', 'Lat', 'chla实测含量（mg/L）'],
        ['validation', '验证点.txt', 'Lan', 'chla实测（mg/L）'],
        ['swapped', 'swapped.txt', 'Lat', 'chla实测含量（mg/L）'],
      ]) {
        await run('raster.sample_points', {
          raster: 'hj.tif', table, bands: [1, 2, 3, 4], datasetRole, tableEpsg: 4326, axisOrder: 'lon_lat',
          encoding: 'GB18030', columns: { id: 'ID', longitude: 'Lon', latitude, measured },
          measuredUnit: 'mg/L', output: datasetRole + '.json',
        })
      }
      const distribution = { ddof: 0, method: 'linear', quantiles: [0.05, 0.25, 0.75, 0.95], breaks: [0, 100, 200, 500] }
      await run('raster.band_statistics', {
        input: 'hj.tif', mask: 'water.tif', bands: [1, 2, 3, 4], distribution, output: 'taihu.json',
      })
      for (const year of ['2002', '2007']) {
        await run('raster.band_statistics', {
          input: year + '.tif', bands: [1], output: year + '.json',
          distribution: { ...distribution, ddof: 1, breaks: [-0.1, 0, 0.1, 0.25] },
        })
      }
      await writeFile(join(evidence, 'calls.json'), JSON.stringify(calls, null, 2) + '\n')
      const oracle = new URL('./readback.py', import.meta.url)
      execFileSync(python, ['-I', '-B', oracle.pathname, s.root, evidence], { timeout: 45000 })
      await s.unload()
    } finally {
      await s.close()
    }
  })
}
