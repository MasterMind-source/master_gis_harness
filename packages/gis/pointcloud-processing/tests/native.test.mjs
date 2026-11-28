import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '@deepseek-ai/dsh-gis-pointcloud-processing'
import { fixture } from './fixture.mjs'

const python = process.env.GIS_TEST_PYTHON
const tool = 'pointcloud.filter'
const inputHash = '659230704ba3e6e4da1a7cbdbcf7f63aa2933727f221964cd8676eec55b2cb73'
const request = { input: 'source.las', output: 'filtered.las', dimension: 'Z', minimum: 2, maximum: 5 }
const sha = data => createHash('sha256').update(data).digest('hex')

async function setup(t, config = {}) {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'pointcloud-native-'))
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeExecutor)
  await ctx.plugin(LocalSubprocessRuntime)
  const fiber = ctx.plugin(Plugin, { python, workspaceRoot: root, maxFileBytes: 1024 * 1024, maxPoints: 10_000, timeoutMs: 30_000, ...config })
  await fiber
  await writeFile(join(root, request.input), fixture())
  let ordinal = 0
  const call = async (args, signal = new AbortController().signal, cwd = root) => {
    const session = { id: 'filter-session', header: { cwd } }
    const result = await ctx.tools.execute({ agent: { id: session.id, session }, signal, calls: [
      { type: 'tool-call', name: tool, id: `filter-${++ordinal}`, arguments: JSON.stringify(args) },
    ] })
    return result.results[0].result
  }
  return { root, ctx, fiber, call }
}

async function reject(call, args, code) {
  const result = await call(args)
  assert.equal(result.isError, true, JSON.stringify(result))
  if (code) assert.ok(JSON.stringify(result).includes(code), JSON.stringify(result))
}

if (process.env.GIS_REGISTRATION_ONLY === '1') {
  test('packaged plugin registers exactly one native tool and unregisters on disposal', async t => {
    const { ctx, fiber, call, root } = await setup(t, { python: '/unused/registration-only' })
    assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), [tool])
    await reject(call, { ...request, pipeline: [] })
    await reject(args => call(args, undefined, join(root, '..')), request, 'PATH_DENIED')
    await fiber.dispose()
    assert.deepEqual(ctx.tools.schemas(), [])
  })
} else {
  assert.ok(python && isAbsolute(python), 'Set GIS_TEST_PYTHON to the absolute interpreter specified by Main')

  test('packaged native tool publishes an inclusive subset with an independent PDAL read-back', async t => {
    const { root, ctx, fiber, call } = await setup(t)
    assert.deepEqual(ctx.tools.schemas().map(schema => schema.name), [tool])
    const result = await call(request)
    assert.equal(result.isError, false, JSON.stringify(result))
    const receipt = result.value
    assert.equal(receipt.qc, 'VERIFIED_READBACK')
    assert.equal(receipt.input.sha256, inputHash)
    assert.deepEqual(receipt.input.bounds, [0, 0, 0, 9, 8, 9])
    assert.equal(receipt.input.pointCount, 4)
    assert.equal(receipt.removed, 2)
    assert.equal(receipt.output.pointCount, 2)
    assert.deepEqual(receipt.output.bounds, [1, 2, 2, 3, 4, 5])
    assert.equal(receipt.provenance.binarySha256, sha(await readFile('/usr/bin/pdal')))
    assert.equal(receipt.provenance.version, '2.9.3')
    assert.equal(receipt.provenance.sessionId, 'filter-session')
    assert.equal(receipt.provenance.callId, 'filter-1')
    const output = await readFile(join(root, request.output))
    assert.equal(receipt.output.sha256, sha(output))
    assert.deepEqual(output.subarray(227), fixture().subarray(247, 287))
    const info = JSON.parse(execFileSync('/usr/bin/pdal', ['info', '--stats', join(root, request.output)], { cwd: root }))
    const z = info.stats.statistic.find(dimension => dimension.name === 'Z')
    assert.deepEqual([z.count, z.minimum, z.maximum], [2, 2, 5])
    assert.equal(sha(await readFile(join(root, request.input))), inputHash)
    await fiber.dispose()
    assert.deepEqual(ctx.tools.schemas(), [])
  })

  test('native tool rejects path escapes, links, overwrites and unapproved recipes', async t => {
    const { root, call } = await setup(t)
    await mkdir(join(root, 'dir'))
    await symlink(join(root, 'dir'), join(root, 'alias'))
    await symlink(request.input, join(root, 'link.las'))
    await writeFile(join(root, 'occupied.las'), 'occupied')
    await reject(call, { ...request, input: '../source.las' }, 'PATH_DENIED')
    await reject(call, { ...request, input: 'https://example.invalid/source.las' }, 'PATH_DENIED')
    await reject(call, { ...request, input: 'link.las' }, 'PATH_DENIED')
    await reject(call, { ...request, output: 'alias/result.las' }, 'PATH_DENIED')
    await reject(call, { ...request, output: request.input }, 'OUTPUT_EXISTS')
    await reject(call, { ...request, output: 'occupied.las' }, 'OUTPUT_EXISTS')
    await reject(call, { ...request, minimum: 6 }, 'INVALID_ARGUMENT')
    await reject(call, { ...request, minimum: 20, maximum: 30 }, 'EMPTY_RESULT')
    await reject(call, { ...request, pipeline: [] })
    await reject(call, { ...request, dimension: 'Classification' })
    const intensity = await call({ ...request, output: 'intensity.las', dimension: 'Intensity', minimum: 20, maximum: 30 })
    assert.equal(intensity.isError, false, JSON.stringify(intensity))
    assert.equal(intensity.value.output.pointCount, 2)
    assert.equal(intensity.value.input.sha256, inputHash)
    await reject(call, { ...request, output: 'empty.las', minimum: 20, maximum: 30 }, 'EMPTY_RESULT')
    await link(join(root, request.input), join(root, 'hardlink.las'))
    await reject(call, request, 'PATH_DENIED')
    assert.equal(sha(await readFile(join(root, request.input))), inputHash)
    assert.equal(await readFile(join(root, 'occupied.las'), 'utf8'), 'occupied')
    assert.deepEqual((await readdir(root)).sort(), ['alias', 'dir', 'hardlink.las', 'intensity.las', 'link.las', 'occupied.las', 'source.las'])
  })

  test('managed deadline leaves the source intact and no named output', async t => {
    const { root, call } = await setup(t, { timeoutMs: 1 })
    await reject(call, request, 'TIMEOUT')
    assert.deepEqual(await readdir(root), [request.input])
    assert.equal(sha(await readFile(join(root, request.input))), inputHash)
  })
}
