import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '@deepseek-ai/dsh-gis-pointcloud-surface'
import { fixture } from './fixture.mjs'

const python = process.env.GIS_TEST_PYTHON || '/usr/bin/python3'
const pdalBinary = process.env.GIS_TEST_PDAL || '/usr/bin/pdal'
const tool = 'pointcloud.surface'
const request = { operation: 'dsm', input: 'source.las', output: 'out/dsm.tif', crs: 'EPSG:32650', bounds: [0, 0, 10, 10], resolution: 1, radius: 1 }
const sha = data => createHash('sha256').update(data).digest('hex')

async function setup(t, config = {}) {
  const ctx = new Context(); const root = await mkdtemp(join(tmpdir(), 'pointcloud-surface-native-'))
  await mkdir(join(root, 'out'))
  t.after(async () => { try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) } })
  await ctx.plugin(SystemPrompt); await ctx.plugin(Tools); await ctx.plugin(NativeExecutor); await ctx.plugin(LocalSubprocessRuntime)
  const fiber = ctx.plugin(Plugin, { python: resolve(python), pdalBinary, pdalVersion: '2.9.3', workspaceRoot: root, maxFileBytes: 16 * 1024 * 1024, maxCells: 10_000, maxOutputBytes: 16 * 1024 * 1024, timeoutMs: 30_000, ...config })
  await fiber; await writeFile(join(root, request.input), fixture(), { flag: 'wx' })
  let ordinal = 0
  const call = async (args, cwd = root) => {
    const session = { id: 'surface-session', header: { cwd } }
    const result = await ctx.tools.execute({ agent: { id: session.id, session }, signal: new AbortController().signal, calls: [{ type: 'tool-call', name: tool, id: `surface-${++ordinal}`, arguments: JSON.stringify(args) }] })
    return result.results[0].result
  }
  return { root, ctx, fiber, call }
}

if (process.env.GIS_REGISTRATION_ONLY === '1') {
  test('registers exactly one tool and disposes it', async t => {
    const { ctx, fiber, call, root } = await setup(t, { python: '/unused/registration-only' })
    assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), [tool])
    const result = await call({ ...request, input: '../source.las' }, join(root, 'out'))
    assert.equal(result.isError, true)
    await fiber.dispose(); assert.deepEqual(ctx.tools.schemas(), [])
  })
} else {
  assert.ok(python && resolve(python) === python, 'Set GIS_TEST_PYTHON to the absolute interpreter specified by Main')

  test('builds and publishes a checked DSM GeoTIFF', async t => {
    const { root, ctx, fiber, call } = await setup(t)
    assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), [tool])
    const result = await call(request)
    assert.equal(result.isError, false, JSON.stringify(result))
    const receipt = result.value
    assert.equal(receipt.receiptVersion, 'gis.receipt.v2')
    assert.deepEqual(receipt.verifiedFacts.map(f => [f.name, f.value]), [['extentWidthM', 10], ['extentHeightM', 10]])
    assert.equal(JSON.parse(result.content[0].text).deliveryCard, 'extentWidthM=10 m (DSM grid width)\nextentHeightM=10 m (DSM grid height)')
    assert.equal(receipt.tool, tool); assert.equal(receipt.operation, 'dsm')
    assert.equal(receipt.backend.version, '2.9.3'); assert.equal(receipt.qc.status, 'PASSED')
    assert.deepEqual(receipt.grid.bounds, [0, 0, 10, 10]); assert.equal(receipt.grid.width, 10); assert.equal(receipt.grid.height, 10)
    assert.equal(receipt.qc.validCells, 4); assert.equal(receipt.qc.nodataCells, 96)
    const output = await readFile(join(root, request.output)); assert.equal(receipt.output.sha256, sha(output)); assert.ok(output.length > 0)
    const input = await readFile(join(root, request.input)); assert.equal(receipt.input.sha256, sha(input))
    await fiber.dispose(); assert.deepEqual(ctx.tools.schemas(), [])
  })

  test('rejects path escapes, overwrites and disabled recipes', async t => {
    const { root, call } = await setup(t)
    assert.equal((await call({ ...request, input: '../source.las' })).isError, true)
    assert.equal((await call({ ...request, operation: 'dtm' })).isError, true)
    await writeFile(join(root, request.output), 'occupied', { flag: 'wx' })
    assert.equal((await call(request)).isError, true)
  })
}
