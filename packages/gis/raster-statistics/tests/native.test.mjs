/** Real DSH Host/ToolsService execution against GDAL and OGR/GEOS. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'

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
    ctx.provide('sandboxPolicy', {
      workspaceRoot: root,
      resolve: ({ session }) => ({ mode: 'workspace-write', workspaceRoot: session?.header?.cwd ?? root }),
    })
    const fiber = ctx.plugin(Plugin, {
      python,
      trustedRoots: [root],
      maxFileBytes: 16 * 1024 * 1024,
      maxCells: 1000,
      maxZones: 10,
      maxComparisons: 10000,
      maxOutputBytes: 1024 * 1024,
      memoryBytes: 2 * 1024 * 1024 * 1024,
      timeoutMs: 30000,
    })
    await fiber
    const session = { id: 'raster-statistics-native-session', header: { cwd: root } }
    const agent = { id: session.id, session }
    let ordinal = 0
    const call = async (name, args, signal = new AbortController().signal) => {
      const id = `native-${++ordinal}`
      const result = (await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], signal, agent,
      })).results[0].result
      return { id, result }
    }
    return { root, ctx, fiber, call, async close() { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) } }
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

test('native host mounts both tools and links band/zonal calls in one Session', { timeout: 60000 }, async () => {
  const s = await setup()
  try {
    execFileSync(python, ['-I', '-B', fixture.pathname, s.root], { timeout: 30000 })
    assert.deepEqual(s.ctx.tools.schemas().map(schema => schema.name).sort(), ['raster.band_statistics', 'raster.zonal_statistics'])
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
    assert.equal(zonal.result.value.sessionId, 'raster-statistics-native-session')

    const denied = await s.call('raster.band_statistics', { input: '../input.tif', output: 'denied.json', bands: [1] })
    assert.equal(denied.result.isError, true)
    await assert.rejects(access(join(s.root, 'denied.json')))
    if (process.env.GIS_RASTER_STATISTICS_EVIDENCE) {
      await writeFile(join(process.env.GIS_RASTER_STATISTICS_EVIDENCE, 'native-host.json'), JSON.stringify({
        schemas: s.ctx.tools.schemas(), sourceHash, band: band.result.value, zonal: zonal.result.value,
      }, null, 2) + '\n')
    }
  } finally {
    await s.close()
  }
})

test('native disposal unregisters the tools', async () => {
  const s = await setup()
  try {
    assert.equal(s.ctx.tools.schemas().length, 2)
    await s.fiber.dispose()
    assert.equal(s.ctx.tools.schemas().length, 0)
  } finally {
    await rm(s.root, { recursive: true, force: true })
  }
})
