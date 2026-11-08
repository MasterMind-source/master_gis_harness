import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { encodeToolNames } from '../src/tool-names.ts'
import LlmRuntime, { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await closeMockServers()
  vi.unstubAllEnvs()
})
const encoded = (name: string): string => `h_${createHash('sha256').update(name).digest('hex').slice(0, 60)}`
const tools = ['gis.vector.info', 'gis_vector_info', 'gis__dot__vector__dot__info', 'h_reserved', '测试.' + 'long'.repeat(30)]
  .map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
function frames(name: string): string[] {
  return [JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
    { index: 0, id: 'call_original', type: 'function', function: { name, arguments: '{"path":"a.gpkg"}' } },
  ] }, finish_reason: null }] }), JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }), '[DONE]']
}
async function setup(url: string, encoding = true): Promise<Context> {
  vi.stubEnv('TOOL_NAMES_TEST_KEY', 'local-test')
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, { providers: { local: {
    api: 'openai-completions', baseURL: url, apiKeyEnv: 'TOOL_NAMES_TEST_KEY',
    ...encoding ? { toolNameEncoding: 'ascii' } : {}, models: [{ id: 'model' }],
  } } })
  return ctx
}
const user = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect.' }] })
it('encodes the complete declaration list, decodes calls and replays original history without mutation', async () => {
  const server = await mockServer([{ events: frames(encoded(tools[0]!.name)) }, { events: textEvents }])
  const ctx = await setup(server.url)
  const result = await assemble(ctx, { provider: 'local', model: 'model', tools, messages: [user()] })
  const call = result.message.content.find(block => block.type === 'tool-call')
  expect(call).toMatchObject({ id: 'call_original', name: tools[0]!.name, arguments: '{"path":"a.gpkg"}' })
  if (call?.type !== 'tool-call') throw new Error('missing tool call')
  const history = [user(), result.message, createToolResultMessage({ callId: call.id, isError: true, content: [{ type: 'text', text: 'permission denied' }] })]
  const saved = JSON.stringify(history)
  const replayed = JSON.parse(saved) as typeof history
  // The historical tool may no longer be declared on the next turn.
  await assemble(ctx, { provider: 'local', model: 'model', tools: tools.slice(1), messages: replayed })
  expect(JSON.stringify(replayed)).toBe(saved)
  const first = server.requests[0] as { tools: { function: { name: string } }[] }
  const names = first.tools.map(tool => tool.function.name)
  expect(names).toEqual(tools.map(tool => encoded(tool.name)))
  expect(new Set(names).size).toBe(tools.length)
  expect(names.every(name => /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true)
  const second = server.requests[1] as { messages: {
    role: string
    tool_calls?: { id: string; function: { name: string; arguments: string } }[]
    tool_call_id?: string
    content: string
  }[] }
  expect(second.messages.find(message => message.role === 'assistant')?.tool_calls).toMatchObject([
    { id: 'call_original', function: { name: encoded(tools[0]!.name), arguments: '{"path":"a.gpkg"}' } },
  ])
  expect(second.messages.find(message => message.role === 'tool')).toMatchObject({ tool_call_id: 'call_original', content: 'permission denied' })
})
it.each(['unknown_wire_name', encoded('retired.tool')])('rejects undeclared provider name %s', async (name) => {
  const server = await mockServer([{ events: frames(name) }])
  const ctx = await setup(server.url)
  const result = await assemble(ctx, { provider: 'local', model: 'model', tools, messages: [user()] })
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'MALFORMED_RESPONSE' } })
})
it('rejects duplicate native declarations before dispatch', async () => {
  const server = await mockServer([])
  const ctx = await setup(server.url)
  const result = await assemble(ctx, { provider: 'local', model: 'model', tools: [tools[0]!, tools[0]!], messages: [user()] })
  expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
  expect(server.requests).toHaveLength(0)
})
it('records original IDs and results through the production AgentLoop and native ToolRuntime', async () => {
  const server = await mockServer([{ events: frames(encoded('gis.vector.info')) }, { events: textEvents }])
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LlmPiAi, { providers: { local: {
    api: 'openai-completions', baseURL: server.url, apiKeyEnv: 'TOOL_NAMES_TEST_KEY',
    toolNameEncoding: 'ascii', models: [{ id: 'model' }],
  } } })
  vi.stubEnv('TOOL_NAMES_TEST_KEY', 'local-test')
  const seen: string[] = []
  ctx.effect(() => ctx.tools.register(defineContentToolFixture({
    name: 'gis.vector.info', description: 'Read metadata', parameters: { path: { type: 'string', required: true } },
    async execute(args) { seen.push(args.path); return [{ type: 'text', text: 'native metadata result' }] },
  })))
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('tool-names-native'), { provider: 'local', model: 'model' })
  const idle = new Promise<void>((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
  agent.followup(user())
  await idle
  expect(seen).toEqual(['a.gpkg'])
  const events = agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
  expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
  const recorded = JSON.stringify(events)
  expect(recorded).toContain('gis.vector.info')
  expect(recorded).toContain('call_original')
  expect(recorded).toContain('native metadata result')
  expect(recorded).not.toContain(encoded('gis.vector.info'))
  expect(server.requests).toHaveLength(2)
})
it('maps in-history tool additions and removals without mutating the source context', () => {
  const context = { messages: [{ role: 'system' as const, content: [], timestamp: 0,
    toolsAdded: [{ name: 'gis.new.tool', description: '', parameters: { type: 'object' as const, properties: {} } }],
    toolsRemoved: [{ name: 'gis.old.tool' }],
  }] }
  const saved = JSON.stringify(context)
  const mapped = encodeToolNames(context, [{ name: 'gis.new.tool' }])
  expect(JSON.stringify(context)).toBe(saved)
  expect(mapped.context.messages[0]).toMatchObject({
    toolsAdded: [{ name: encoded('gis.new.tool') }], toolsRemoved: [{ name: encoded('gis.old.tool') }],
  })
  expect(mapped.decode(encoded('gis.new.tool'))).toBe('gis.new.tool')
  expect(() => mapped.decode(encoded('gis.old.tool'))).toThrow('unknown or undeclared')
})
it('preserves native wire names on routes without the compatibility option', async () => {
  const server = await mockServer([{ events: frames(tools[0]!.name) }])
  const ctx = await setup(server.url, false)
  const result = await assemble(ctx, { provider: 'local', model: 'model', tools, messages: [user()] })
  expect(result.message.content.find(block => block.type === 'tool-call')).toMatchObject({ name: tools[0]!.name })
  expect(server.requests[0]).toMatchObject({ tools: tools.map(tool => ({ function: { name: tool.name } })) })
})
