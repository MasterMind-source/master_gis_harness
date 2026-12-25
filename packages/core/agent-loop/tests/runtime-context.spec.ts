import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { projectModelMessages, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '../src/index.ts'
import { RuntimeContextProjection } from '../src/runtime-context.ts'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test-compaction': { kind: 'test-compaction' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'

function contextMessage(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE },
  })
}

describe('RuntimeContextProjection', () => {
  it('restores the latest visible owned snapshot and ignores other sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('runtime-context-replay'))
    const retained = session.append('user/message', contextMessage('retained'), { surfaceOp: 'append' })
    const shadowed = session.append('user/message', contextMessage('shadowed'), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowed.seq, endSeq: shadowed.seq },
      sourceEventSeqs: [shadowed.seq],
    })

    const projection = new RuntimeContextProjection(ctx, session)
    expect(session.surface.nodes).toContain(retained.seq)
    expect(projection.project('retained', [])).toBeUndefined()
    expect(projection.project('next', [{ name: 'sandbox:policy', text: 'policy' }])?.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [{ name: 'sandbox:policy', text: 'policy' }],
    })

    const other = ctx.sessions.create(SessionId('runtime-context-other'))
    other.append('user/message', contextMessage('other'), { surfaceOp: 'append' })
    expect(projection.project('retained', [])).toBeUndefined()
  })
})

describe('agent/request-projection', () => {
  it('validates history thresholds even when eviction is disabled', () => {
    expect(() => AgentLoop.Config({ historicalCodePolicy: { enabled: false, workflowBytes: 0 } }))
      .toThrow(/historicalCodePolicy/u)
    expect(AgentLoop.Config({ historicalCodePolicy: { toolOutputBytes: false } }).historicalCodePolicy)
      .toMatchObject({ enabled: true, toolOutputBytes: false })
  })

  it('refreshes state on every attempt and replays revocation, disposal and model switches', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echo',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'one result' }] },
    }))
    const code = ['~~~python', 'print("historical code")\n'.repeat(100), '~~~'].join('\n')
    const adapter = new MockAdapter([
      toolCallResponse('one-call', 'echo', {}),
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'window' } } }],
      textResponse('retried'),
      textResponse('switched'),
      textResponse(code),
      textResponse('unmounted'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-projection'), { provider: 'mock', model: 'first' })
    const attempts: Array<[string, number]> = []
    let granted = true
    const remove = ctx.on('agent/request-projection', ({ agent: subject, config, step }, next) => {
      const other = next()
      if (subject !== agent) return other
      attempts.push([config.model, step])
      return granted ? [...other, { name: 'gis-state', text: 'Selected asset permitted' }] : other
    })
    ctx.on('agent/request-error', async ({ failure }, next) => {
      if (failure.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
      granted = false
      return { kind: 'retry' }
    })

    async function turn(text: string): Promise<void> {
      const idle = new Promise<void>((resolve) => {
        const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
          if (subject !== agent || status !== 'idle') return
          dispose()
          resolve()
        })
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await idle
    }

    await turn('first turn')
    granted = true
    agent.model.select({ provider: 'mock', model: 'second' })
    await turn('second turn')
    remove()
    await turn('third turn')
    await turn('fourth turn')

    expect(attempts).toEqual([['first', 1], ['first', 2], ['first', 2], ['second', 1]])
    const events = agent.session.snapshotEvents()
    const requests = adapter.requests
    expect(requests).toHaveLength(6)
    for (const request of requests) {
      const settlement = events.find(event => (event.type === 'assistant/message' || event.type === 'assistant/attempt')
        && event.data.requestId === request.requestId)
      expect(settlement).toBeDefined()
      expect(projectModelMessages(events.slice(0, settlement!.seq)).messages).toEqual(request.messages)
      expect(request.messages.filter(message => message.source?.kind === 'request-state')).toHaveLength(1)
    }
    expect(requests.map(request => JSON.stringify(request.messages).includes('Selected asset permitted')))
      .toEqual([true, true, false, true, false, false])
    expect(requests[2]?.messages.filter(message => message.role === 'tool')).toHaveLength(1)
    expect(requests[5]?.messages.some(message => message.content.some(block =>
      block.type === 'text' && block.text.includes('assistant-code')))).toBe(true)
    expect(JSON.stringify(requests[5]?.messages)).not.toContain('historical code')
    expect(events.find(event => event.type === 'assistant/message' && event.data.turn === 3))
      .toMatchObject({ data: { message: { content: [{ type: 'text', text: code }] } } })
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
    expect(JSON.stringify(events.find(event => event.type === 'user/message' && event.data.source.kind === 'request-state')))
      .toContain('Selected asset permitted')
  })
})
