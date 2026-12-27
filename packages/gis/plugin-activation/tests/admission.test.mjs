import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runProfile } from '../../../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../../boot/app-boot/lib/index.js'
import { SessionId } from '../../../core/session/lib/index.js'

const name = 'offline_fixture'
const selection = { provider: 'fixture', model: 'fixture' }

test('Agent admission isolates Sessions and invalidates stale native step dispatch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-admission-'))
  const saved = process.env.DSH_HOME
  const handles = []
  let host
  t.after(async () => {
    for (const handle of handles.reverse()) await handle.dispose()
    await host?.fiber.dispose()
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
    await rm(root, { recursive: true, force: true })
  })
  process.env.DSH_HOME = join(root, 'dsh')
  await mkdir(process.env.DSH_HOME)
  const patch = join(root, 'activation.yml')
  await writeFile(patch, JSON.stringify([{
    id: 'gis-plugin-activation',
    config: { schemaVersion: 1, revision: 'admission-fixture', entries: [{
      id: 'gis-probe', binding: null, optional: [], requires: [], readiness: 'not-required',
    }] },
  }]))
  host = (await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'web', patchFiles: [patch],
    args: ['--port', '0', '--no-open'] })).ctx
  assert.equal(host.get('pluginManager'), undefined)
  const entries = new Map([...host.loader.entries()].map(entry => [entry.options.id, entry]))
  assert.equal(entries.get('ui-plugin-manager').disabled, true)
  assert.equal(entries.get('tool-plugin-manager').disabled, true)
  host.effect(() => host.tools.register({
    name, description: 'Report fixture execution', parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'Executed.' }] },
    execute: async () => ({ ran: true }),
  }))
  for (const id of ['session-a', 'session-b']) {
    handles.push(await host.agents.create({
      sessionId: SessionId(id), meta: { cwd: root }, agentOptions: selection,
    }))
  }
  const [a, b] = handles.map(handle => handle.agent)
  const activation = host.gisPluginActivation
  assert.throws(() => activation.gateSessionTool(a, 'missing_fixture'), /UNSUPPORTED_TOOL/u)
  const gate = activation.gateSessionTool(a, name)
  const other = activation.gateSessionTool(b, name)
  const live = new AbortController().signal
  const resolve = (agent, signal = live) => host.tools.resolve({ agent, signal, modelSelection: selection })
  const execute = async (agent, toolSet) => (await host.tools.execute({
    agent, signal: live, toolSet, calls: [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: '{}' }],
  })).results[0].result
  assert.equal((await resolve(a)).view(a).has(name), false)
  assert.equal(gate.confirm(AbortSignal.abort()), false)
  assert.equal(gate.confirm(live), true)
  const first = await resolve(a)
  assert.equal((await execute(a, first)).isError, false)
  assert.equal((await execute(b, first)).isError, true)
  assert.equal((await resolve(b)).view(b).has(name), false)
  await assert.rejects(resolve(a, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(gate.confirm(live), true)
  assert.equal((await execute(a, first)).isError, true)
  first.dispose()
  const confirmed = await resolve(a)
  gate.revoke()
  assert.equal((await execute(a, confirmed)).isError, true)
  confirmed.dispose()
  assert.equal((await execute(a, await resolve(a))).isError, true)
  gate.restore()
  assert.equal(gate.confirm(live), false)
  assert.equal((await execute(a, await resolve(a))).isError, false)
  assert.equal((await execute(b, await resolve(b))).isError, true)
  let revision = null
  host.provide('gisRoutePolicy', {
    revision: (sessionId, tool) => tool === name ? sessionId === a.session.id ? revision : null : undefined,
  })
  const routed = activation.gateSessionTool(a, name)
  assert.equal(routed.confirm(live), false)
  revision = 1
  assert.equal(routed.confirm(live), true)
  const routedStep = await resolve(a)
  assert.equal((await execute(a, routedStep)).isError, false)
  revision = 2
  assert.equal((await execute(a, routedStep)).isError, true)
  routedStep.dispose()
  assert.equal((await resolve(a)).view(a).has(name), false)
  routed.restore()
  other.restore()
})
