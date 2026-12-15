/** Run beside an unpacked package in an isolated host with the test services installed. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SessionStore from '@deepseek-ai/dsh-session'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import Tools from '@deepseek-ai/dsh-tools'

const { GIS_OVERLAYS, GIS_SCENES, GIS_RESULTS } = process.env
const config = async group => {
  const file = join(GIS_OVERLAYS, `group_${group}.overlay.yml`)
  const rows = JSON.parse(await readFile(file, 'utf8')).flatMap(patch => patch.insert)
  return rows.find(row => row.id === 'gis-raster-algebra').config
}

test('packed algebra registers atomically and publishes only verified Session results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-'))
  const ctx = new Context()
  try {
    for (const plugin of [SystemPrompt, Tools, NativeExecutor, LocalSubprocessRuntime, SessionStore]) {
      await ctx.plugin(plugin)
    }
    const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
    const agent = { ctx, id: session.id, session }
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    const name = new URL('../package/lib/index.js', import.meta.url).href
    const expected = JSON.parse(await readFile(new URL('model-schema.json', import.meta.url)))
    const load = async settings => {
      await ctx.loader.root.update([{ id: 'algebra', name, config: settings }])
      await ctx.loader.await()
      return ctx.loader.resolve('algebra').fiber.await()
    }
    const unload = async () => {
      await ctx.loader.update('algebra', { disabled: true })
      await ctx.loader.root.update([])
      await ctx.loader.await()
      assert.deepEqual(ctx.tools.schemas(), [])
    }
    const b = await config('b')
    const c = await config('c')
    for (const settings of [b, c]) {
      await load(settings)
      assert.deepEqual(ctx.tools.schemas(), expected)
      await unload()
    }
    console.log('Overlay schemas and unload verified', { b, c })
    for (const field of ['maxFileBytes', 'maxCells', 'maxTempBytes']) {
      await assert.rejects(load({ ...c, [field]: 0 }), new RegExp(field))
      await unload()
    }
    console.log('Invalid file, cell and temporary budgets rejected')
    const settings = { ...c, trustedRoots: [root] }
    await load(settings)
    const second = ctx.tools.definitions().find(tool => tool.name === 'raster.mask_reclass')
    await unload()
    const release = ctx.tools.register(second)
    await assert.rejects(load(settings), /raster\.mask_reclass/)
    assert.deepEqual(ctx.tools.schemas().map(tool => tool.name), ['raster.mask_reclass'])
    release()
    await unload()
    await load(settings)
    assert.deepEqual(ctx.tools.schemas(), expected)
    console.log('Second registration conflict rolled back, reload verified')

    const scenes = action => JSON.parse(execFileSync(c.python, [
      '-I', '-B', fileURLToPath(new URL('real_scenes.py', import.meta.url)), action, GIS_SCENES, root,
    ]))
    const requests = scenes('prepare')
    let serial = 0
    const execute = async (args, signal = new AbortController().signal) => {
      const id = `scene-${++serial}`
      const calls = [{ type: 'tool-call', id, name: 'raster.algebra', arguments: JSON.stringify(args) }]
      const batch = await ctx.tools.execute({ calls, agent, signal })
      const result = batch.results[0].result
      if (!result.isError) {
        assert.deepEqual(result.value.context, { sessionId: session.id, callId: id })
        assert.deepEqual(result.value, JSON.parse(await readFile(join(root, args.output, 'manifest.json'))))
      }
      return result
    }
    const [qa] = requests
    for (const args of requests) {
      const result = await execute(args)
      assert.equal(result.isError, false, JSON.stringify(result))
      console.log(args.output, result.value.context, result.value.qc)
    }
    const manifest = join(root, 'qa', 'manifest.json')
    const original = await readFile(manifest)
    for (const [args, code] of [[qa, 'OUTPUT_EXISTS'], [{ ...qa, output: 'bad', expression: 'valid(b1 + 1)' }, 'EXPRESSION_NOT_ALLOWED']]) {
      const result = await execute(args)
      assert.equal(result.isError, true)
      assert.match(JSON.stringify(result), new RegExp(code))
      console.log('Rejected', code)
    }
    assert.equal((await execute({ ...qa, output: 'cancelled' }, AbortSignal.abort())).isError, true)
    assert.deepEqual(await readFile(manifest), original)
    const verified = scenes('verify')
    console.log('Independent readback', JSON.stringify(verified))
    await unload()
    assert.equal((await execute({ ...qa, output: 'disposed' })).isError, true)
    const files = await readdir(root)
    assert.equal(files.some(file => ['bad', 'cancelled', 'disposed'].includes(file) || file.startsWith('.raster-algebra-')), false)
    assert.equal((await readdir(tmpdir())).some(file => file.startsWith('gis-raster-algebra-')), false)
    console.log('Cancellation, disposal and staging cleanup verified')
    if (GIS_RESULTS) {
      for (const args of requests) await cp(join(root, args.output), join(GIS_RESULTS, args.output), { recursive: true })
      await copyFile(join(root, 'taihu_water_mask.tif'), join(GIS_RESULTS, 'taihu_water_mask.tif'))
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
