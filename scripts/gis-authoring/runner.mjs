/** Trusted fixture bundled from built Host services. Dynamic candidate import occurs only inside bwrap. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Context } from '../../vendor/cordis/lib/index.js'
import SystemPrompt from '../../packages/core/system-prompt/lib/index.js'
import Tools from '../../packages/core/tools/lib/index.js'
import * as Native from '../../packages/core/tool-executor-native/lib/index.js'
import Sessions from '../../packages/core/session/lib/index.js'
import Projections from '../../packages/session/session-projection/lib/index.js'
import Policy from '../../packages/sandbox/sandbox-policy/lib/index.js'
import Fs from '../../packages/fs/fs-sandbox/lib/index.js'
import * as Workspace from '../../packages/gis/data-workspace/lib/index.js'

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const { stage, kind, id } = read('/home/trial/profiles/user/bundle.json')
const ctx = new Context()
const results = []
let registrationsAfterDispose
try {
  for (const service of [SystemPrompt, Tools, Native, Sessions, Projections]) await ctx.plugin(service)
  const cwd = '/work'
  const session = ctx.sessions.create(undefined, { meta: { cwd } })
  const agent = { id: session.id, session, ctx }
  async function invoke(name, args) {
    const { results: [row] } = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(3000),
      calls: [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }] })
    return row.result
  }
  let fiber
  if (kind === 'workbench') {
    const task = read(stage + '/task.json')
    assert.equal(task.id, id)
    await ctx.plugin(Policy, { mode: 'read-only', workspaceRoot: cwd })
    await ctx.plugin(Fs, { cwd })
    writeFileSync('sample.geojson', JSON.stringify({ type: 'Point', coordinates: [2, 4] }))
    fiber = ctx.plugin(Workspace)
    await fiber
    for (const { plugin, tool } of task.steps) {
      assert.equal(plugin, Workspace.name)
      const listing = tool === 'workspace.discover'
      const result = await invoke(tool, { path: listing ? '.' : 'sample.geojson' })
      assert.equal(result.isError, false, JSON.stringify(result))
      if (listing) assert.deepEqual(result.value.entries.map(entry => entry.name), ['sample.geojson'])
      else {
        assert.equal(tool, 'workspace.reference')
        const resolved = await invoke('workspace.resolve', { ref: result.value.ref })
        assert.equal(resolved.value.absolutePath, '/work/sample.geojson')
      }
      results.push({ tool, value: result.value })
    }
  } else {
    const pkg = read(stage + '/package.json')
    const candidate = await import(pathToFileURL(stage + '/' + pkg.exports).href)
    assert.equal(candidate.name, id)
    assert.deepEqual(candidate.inject, ['tools'])
    fiber = ctx.plugin(candidate)
    await fiber
    const [registered] = ctx.tools.schemas()
    assert.equal(registered.name, candidate.TOOL_ID)
    assert.deepEqual(registered.parameters, read(stage + '/schema.json').input)
    const result = await invoke(registered.name, { points: [[-2, 7], [4, 1], [0, 3]] })
    assert.equal(result.isError, false, JSON.stringify(result))
    const bounds = read(stage + '/schema.json').output.required.includes('bbox')
    assert.deepEqual(result.value, bounds ? { count: 3, bbox: [-2, 1, 4, 7] } : { count: 3 })
    assert.equal((await invoke(registered.name, { points: [[181, 0]] })).isError, true)
    results.push({ tool: registered.name, entry: pkg.exports, value: result.value })
  }
  await fiber.dispose()
  registrationsAfterDispose = ctx.tools.schemas().length
  assert.equal(registrationsAfterDispose, 0)
} finally {
  await ctx.fiber.dispose()
}
console.log(JSON.stringify({ results, registrationsAfterDispose }))
