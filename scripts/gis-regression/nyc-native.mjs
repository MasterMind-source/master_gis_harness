import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'

const lane = process.cwd()
const workspace = join(lane, 'workspace')
const evidence = join(lane, 'evidence')
const ctx = new Context()
const save = (name, value) => writeFile(join(evidence, name), JSON.stringify(value, null, 2) + '\n')
const core = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native', 'subprocess-local']
const config = {
  python: '/usr/bin/python3', workspaceRoot: workspace, maxFileBytes: 33554432, maxOutputBytes: 33554432,
  maxFeatures: 5000, maxFields: 40, maxPairs: 500000, maxCandidates: 8000000, maxOutputRows: 8000, timeoutMs: 90000,
}
const entries = core.map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
entries.push(
  { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
  { id: 'gis-spatial-join', name: '@deepseek-ai/dsh-gis-vector-spatial-join', config },
)
await mkdir(evidence, { recursive: true })
await save('profile.json', entries)
try {
  ctx.baseUrl = pathToFileURL(lane + '/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(evidence, 'profile.json')).href } })
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].map(entry => entry.fiber?.await()))
  assert(ctx.tools.schemas().some(tool => tool.name === 'spatial.relate'))
  const session = ctx.sessions.create('nyc-mta-pfirm-review', { meta: { cwd: workspace } })
  const agent = { id: session.id, session, ctx }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  async function call(callId, args) {
    const tool = 'spatial.relate'
    const argumentsJson = JSON.stringify(args)
    session.append('tool/call', { turn: 1, step: 1, callId, name: tool, arguments: argumentsJson })
    const reply = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(100000),
      calls: [{ type: 'tool-call', id: callId, name: tool, arguments: argumentsJson }] })
    const result = reply.results[0].result
    const value = result.isError ? result.error : result.value
    const record = { tool, callId, args, isError: result.isError, value }
    await save(args.output + '.receipt.json', record)
    return record
  }
  const testCases = [
    ['entrances-wgs84', 'entrances', 'crs-reject', null],
    ['entrances-utm', 'entrances', 'exact', 106],
    ['entrances-25m', 'entrance_buffers', '25m', 176],
    ['entrances-50m', 'entrance_buffers', '50m', 241],
  ]
  for (const [file, layer, suffix, pairs] of testCases) {
    const output = 'screen-' + suffix + '.gpkg'
    const record = await call('nyc-' + suffix, { a: { input: 'inputs/' + file + '.gpkg', layer },
      b: { input: 'inputs/floodplain-utm.gpkg', layer: 'floodplain' }, mode: 'relation_count', predicate: 'intersects', output })
    if (pairs === null) {
      assert.equal(record.isError, true)
      assert.match(JSON.stringify(record.value), /CRS/i)
      await assert.rejects(access(join(workspace, output)), { code: 'ENOENT' })
    } else {
      assert.equal(record.isError, false, JSON.stringify(record.value))
      assert.equal(record.value.metrics.pairs, pairs)
      assert.equal(record.value.metrics.output_rows, 2120)
      assert.equal(record.value.qc.readbackPassed, true)
      assert.equal(record.value.output.sha256, createHash('sha256').update(await readFile(join(workspace, output))).digest('hex'))
    }
    console.log(suffix, record.isError ? record.value : record.value.metrics)
  }
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await save('session.json', { header: session.header, events: session.snapshotEvents() })
} finally {
  await ctx.fiber.dispose()
}
