import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { boot } from '../../../boot/app-boot/lib/index.js'
import { SessionId } from '../../../core/session/lib/index.js'
import { defineTool } from '../../../core/tools/lib/index.js'
import { HarnessError } from '../../../llm/llm/lib/index.js'
import { GisHarnessError, gisRetryPolicies } from '../lib/index.js'

test('native tool execution and session logging preserve only structured HarnessError codes', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'gis-error-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const profile = join(temporary, 'cordis.yml')
  const rows = [
    ['session-projection', 'session/session-projection'],
    ['session', 'core/session'],
    ['system-prompt', 'core/system-prompt'],
    ['tools', 'core/tools'],
    ['tool-executor-native', 'core/tool-executor-native'],
    ['llm', 'llm/llm'],
    ['agent', 'core/agent'],
    ['agent-loop', 'core/agent-loop'],
  ].map(([id, path]) => ({
    id, name: new URL(`../../../${path}/lib/index.js`, import.meta.url).href, required: true,
  }))
  await writeFile(profile, JSON.stringify(rows))
  const ctx = await boot('gis-error-fixture', profile, undefined, undefined, new URL('../../../../', import.meta.url).href)
  t.after(() => ctx.fiber.dispose())

  const noAutoRetry = ['CANCELLED', 'PATH_DENIED', 'PERMISSION_DENIED', 'OUTCOME_UNKNOWN',
    'RECOVERY_REQUIRED', 'OUTPUT_CONFLICT', 'OUTPUT_EXISTS']
  const correctInput = ['INVALID_ARGS', 'INVALID_INPUT', 'SCHEMA_INVALID', 'CRS_MISSING', 'CRS_MISMATCH',
    'CRS_GEOGRAPHIC_UNSUPPORTED']
  const cases = [['plain_error', Object.assign(new Error('Access denied.'), { code: 'PATH_DENIED' })]]
  for (const [codes, retryPolicy] of [[noAutoRetry, 'no-auto-retry'], [correctInput, 'correct-input']]) {
    for (const code of codes) {
      const error = new GisHarnessError('GIS fixture failure.', code)
      assert.ok(error instanceof HarnessError)
      assert.equal(error.retryPolicy, retryPolicy)
      assert.equal(gisRetryPolicies[code], retryPolicy)
      cases.push([`gis_${code.toLowerCase()}`, error])
    }
  }

  const executed = []
  for (const [name, error] of cases) {
    ctx.tools.register(defineTool({
      name, description: 'Fixture for a structured GIS failure.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() {
        executed.push(name)
        throw error
      },
    }))
  }
  const handle = await ctx.agents.create({
    sessionId: SessionId('error-passthrough'),
    agentOptions: { provider: 'unused-offline', model: 'unused-offline' },
  })
  try {
    const agent = handle.agent
    const batch = await ctx.tools.execute({
      agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
      calls: cases.map(([name]) => ({ name, id: name, type: 'tool-call', arguments: '{}' })),
    })
    const eventErrors = new Map(agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
      .map(event => [event.data.message.toolCallId, event.data.error]))
    assert.deepEqual(executed.sort(), cases.map(([name]) => name).sort())
    assert.equal(batch.results.length, cases.length)
    assert.equal(eventErrors.size, cases.length)
    for (const [index, [name, error]] of cases.entries()) {
      const result = batch.results[index].result.error.info
      const event = eventErrors.get(name)
      assert.ok(eventErrors.has(name), name)
      const expectedCode = error instanceof HarnessError ? error.code : undefined
      assert.equal(result?.code, expectedCode, name)
      assert.equal(event?.code, expectedCode, name)
      if (expectedCode !== undefined) {
        assert.equal(result.name, 'GisHarnessError', name)
        assert.equal(event.name, 'GisHarnessError', name)
        assert.equal(gisRetryPolicies[event.code], error.retryPolicy, name)
      }
    }
  } finally {
    await handle.dispose()
  }
})
