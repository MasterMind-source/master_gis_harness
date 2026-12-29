import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { type SessionEvent } from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it, vi } from 'vitest'

const { verifyRow } = vi.hoisted(() => ({
  verifyRow: vi.fn(async (_row: unknown, _evidence: { events: SessionEvent[] }) => []),
}))

// The injected deployment uses a local Session. Artifact readback requires GIS workers.
vi.mock('../../../../scripts/gis-e2e/live-host.mjs', () => ({}))
vi.mock('../../../../scripts/gis-e2e/smoke-host.mjs', () => ({}))
vi.mock('../../../../scripts/gis-e2e/analytics.mjs', () => ({}))
vi.mock('../../../../scripts/gis-e2e/verify.mjs', () => ({
  tableSchema: { parse: (rows: unknown) => rows },
  usageSchema: { parse: (usage: unknown) => usage },
  clean: () => true,
  substitute: (args: unknown) => args,
  verifyRow,
}))

const toolName = 'raster.inspect'
const row = {
  id: 'refused', group: 'G2', isolated: true, prompt: 'Inspect the raster.',
  tools: [{ name: toolName, args: {}, facts: { width: 1 }, read: { width: 1 } }],
}

it.each(['refusal', 'content_filter', 'MODEL_REFUSED'])('rejects %s before accepting a table-runner tool call', async (refusal) => {
  verifyRow.mockClear()
  const next = vi.fn(async () => refusal === 'MODEL_REFUSED'
    ? { error: { code: refusal } }
    : {
      type: 'message', id: 'upstream-message', stop_reason: refusal,
      usage: { input_tokens: 10, output_tokens: 2 },
      content: [{ type: 'tool_use', id: 'call-1', name: 'gis_0', input: {} }],
    })
  const execute = vi.fn(() => { throw new Error('unexpected tool execution') })
  const { runTable } = await vi.importActual<{
    runTable: (
      rows: (typeof row)[],
      adapter: { provider: string; model: string; secrets: string[]; next: typeof next },
      deploy: (lane: string, after: (close: () => Promise<void>) => void) => Promise<object>,
    ) => Promise<unknown>
  }>('../../../../scripts/gis-e2e/table-runner.mjs')
  const report = await runTable([row], { provider: 'offline', model: 'mock', secrets: [], next }, async (lane, after) => {
    const ctx = new Context()
    after(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(Persistence, { root: join(lane, 'sessions'), compression: 'none' })
    return {
      root: lane,
      variables: {},
      ctx: {
        sessions: ctx.sessions,
        sessionPersistence: ctx.sessionPersistence,
        tools: { schemas: () => [{ name: toolName, description: 'Inspect', parameters: { type: 'object' } }], execute },
      },
    }
  })
  expect(report).toMatchObject([{ failure: 'RESPONSE', passed: false, requests: [] }])
  expect(verifyRow).toHaveBeenCalledTimes(1)
  expect(verifyRow.mock.calls[0]?.[1].events.map(event => event.type))
    .toEqual(['turn/start', 'step/start', 'user/message'])
  expect(next).toHaveBeenCalledTimes(1)
  expect(execute).not.toHaveBeenCalled()
})
