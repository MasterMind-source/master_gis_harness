import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage, HarnessError, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { boot } from '../../../boot/app-boot/lib/index.js'

const tripTool = 'vector.buffer'
const parallelTool = 'dataset.attributes.clean'
const downloads = ['web_fetch', 'gis_public_dataset_download']
const workflows = ['gis.workflow.create', 'gis.workflow.run']
const inspection = ['gis_hardware_advise', 'gis_discover_capabilities', 'workspace.discover', 'gis.provenance.query']
const blocked = [tripTool, parallelTool, ...downloads, ...workflows]
const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const call = name => ({ type: 'tool-call', id: crypto.randomUUID(), name, arguments: '{}' })

class Replay extends LlmAdapter {
  requests = []

  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 100000 } }
  }

  async *stream(options) {
    this.requests.push(options)
    const names = [[tripTool, parallelTool], ['web_fetch'], [tripTool, ...downloads]][this.requests.length - 1] ?? []
    const blocks = [
      ...(this.requests.length === 2 ? [{ type: 'text', text: 'Broker admission failed. Inspect leases offline with broker-cli.ts.' }] : []),
      ...names.map(call),
    ]
    if (!blocks.length) blocks.push({ type: 'text', text: 'Done.' })
    for (const [index, block] of blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'finish', reason: { kind: names.length ? 'tool-calls' : 'stop' } }
  }
}

test('workbench stops cross-tool dispatch after Broker refusal and grants one diagnostic step', { timeout: 15_000 }, async t => {
  const root = await realpath(await mkdtemp('/var/tmp/gis-broker-circuit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profile = join(root, 'cordis.yml')
  const rows = [
    'session/session-projection', 'core/session', 'core/system-prompt', 'core/tools',
    'core/tool-executor-native', 'llm/llm', 'core/agent', 'core/agent-loop',
  ].map(path => ({
    id: path.split('/').at(-1), name: new URL(`../../../${path}/lib/index.js`, import.meta.url).href, required: true,
  }))
  rows.push({
    id: 'sandbox-policy', name: new URL('../../../sandbox/sandbox-policy/lib/index.js', import.meta.url).href,
    required: true, config: { workspaceRoot: root, mode: 'workspace-write' },
  }, {
    id: 'gis-workbench-policy', name: new URL('../src/index.ts', import.meta.url).href,
    required: true, config: { workspaceRoot: root },
  })
  await writeFile(profile, JSON.stringify(rows))
  const ctx = await boot('gis-broker-circuit', profile)
  t.after(() => ctx.fiber.dispose())
  const replay = new Replay()
  ctx.llm.registerAdapter(['broker-fixture'], replay)
  const options = { meta: { cwd: root }, agentOptions: { provider: 'broker-fixture', model: 'broker-fixture' } }
  const { agent } = await ctx.agents.create(options)
  const { agent: other } = await ctx.agents.create(options)
  const parallelStarted = Promise.withResolvers()
  const releaseParallel = Promise.withResolvers()
  const tripped = Promise.withResolvers()
  const entered = []
  let refuse = true
  for (const name of [...blocked, ...inspection]) {
    ctx.effect(() => ctx.tools.register({
      name, description: name, parameters: {}, isConcurrencySafe: () => true,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_args, exec) {
        entered.push([exec.agent, name])
        if (exec.agent === agent && refuse && name === tripTool) {
          await parallelStarted.promise
          throw Object.assign(new HarnessError('No Broker capacity.', 'RESOURCE_BUSY'), { name: 'SandboxError' })
        }
        if (name === parallelTool) {
          parallelStarted.resolve()
          await releaseParallel.promise
          exec.signal.throwIfAborted()
        }
        return name
      },
    }))
  }
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent === agent && exec.name === tripTool && result.error?.info?.code === 'RESOURCE_BUSY') tripped.resolve(result)
  })
  const signal = AbortSignal.timeout(10_000)
  const run = (caller, names, toolSet) => ctx.tools.execute({ agent: caller, calls: names.map(call), signal, toolSet })
  try {
    agent.followup(user('Process the GIS data.'))
    const refusal = await Promise.race([tripped.promise, new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })])
    assert.deepEqual(refusal.error.info, { name: 'SandboxError', code: 'RESOURCE_BUSY' })
    assert.match(refusal.content.at(-1).text, /final reply now.*broker-cli\.ts.*broker inspect/u)
    const denied = await run(agent, blocked)
    for (const { result } of denied.results) {
      assert.equal(result.isError, true)
      assert.match(result.error.message, /Broker admission is blocked for this turn/u)
    }
    const admission = await ctx.tools.resolve({ agent, signal, modelSelection: options.agentOptions })
    try {
      const toolName = workflows[1]
      const gisWorkflow = {
        pluginId: 'gis-workflow-dag', toolName, authScope: 'workspace', sideEffects: 'workspace_write',
        inputPorts: [], confirmPolicy: () => assert.fail('blocked workflow was authorized'),
      }
      const { results: [{ result }] } = await run(agent, [toolName], { ...admission, gisWorkflow })
      assert.match(result.error.message, /Broker admission is blocked for this turn/u)
    } finally {
      admission.dispose()
    }
    assert.deepEqual((await run(agent, inspection)).results.map(({ result }) => result.value), inspection)
    assert.equal((await run(other, [tripTool])).results[0].result.value, tripTool)
    assert.deepEqual(entered.filter(([owner]) => owner === agent).map(([, name]) => name),
      [tripTool, parallelTool, ...inspection])
  } finally {
    releaseParallel.resolve()
  }
  await agent.whenIdle()
  assert.equal(replay.requests.length, 2)
  refuse = false
  agent.followup(user('Begin a fresh GIS turn.'))
  await agent.whenIdle()
  assert.equal(replay.requests.length, 4)
  assert.match(JSON.stringify(replay.requests[1].messages), /docs\/gis\/operations\.zh\.md#recover-broker-leases/u)
  const events = agent.session.snapshotEvents()
  assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => event.data.turn), [1, 1, 2, 2])
  const results = events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(result => Boolean(result.isError)), [true, false, true, false, false, false])
  assert.deepEqual(entered.filter(([owner]) => owner === agent).map(([, name]) => name),
    [tripTool, parallelTool, ...inspection, tripTool, ...downloads])
})
