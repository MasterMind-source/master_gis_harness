import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import McpResources from '@deepseek-ai/dsh-mcp-resources'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { registerConnector, registerServerContext, type McpConnectorStatus } from '../src/server-context.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

async function setup() {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(McpResources)
  return ctx
}

describe('MCP server context', () => {
  it('publishes literal instructions and withdraws the prompt and resource provider together', async () => {
    const ctx = await setup()
    let instructions = 'MCP server: docs\nKeep {{server.template}} literal.'
    const fiber = await ctx.plugin({ apply(inner: Context) {
      registerServerContext(inner, 'docs', {
        resources: { request: async () => ({ resources: [] }) },
        instructions: () => instructions,
      })
    } })
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain(instructions)
    instructions = 'MCP server: docs\nUpdated instructions.'
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain(instructions)
    await fiber.dispose()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('MCP server: docs')
    const result = await executeToolFixture(ctx, {
      name: 'list_mcp_resources', arguments: { server: 'docs' },
      callId: ToolCallId('disposed-resource'), signal: new AbortController().signal,
    })
    expect(result.isError).toBe(true)
  })

  it('shows scoped server instructions only to the owning scope', async () => {
    const ctx = await setup()
    const scopeKey = {}
    await ctx.plugin({ apply(inner: Context) {
      const scoped = createScope(inner, scopeKey)
      registerServerContext(scoped.ctx, 'private', {
        resources: { request: async () => ({ resources: [] }) },
        instructions: () => 'Private server instructions.',
      })
    } })
    expect(renderPrompt(await ctx.systemPrompt.assemble({ scope: scopeKey }))).toContain('Private server instructions.')
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('Private server instructions.')
  })

  it('limits management to exact session ownership even across nested scopes and roots', async () => {
    const ctx = await setup()
    const owner = Session.create(SessionId('mcp-parent'))
    const child = Session.create(SessionId('mcp-child'))
    const parentKey = { session: owner }
    const parent = createScope(ctx, parentKey)
    createScope(ctx, { session: child }, { parent: parentKey })
    const status: McpConnectorStatus = {
      connectorId: 'mcp:docs', serverName: 'docs', kind: 'mcp', state: 'connected', generation: 1,
      policy: { transport: 'stdio', automaticReconnect: false, inventory: 'pinned', resources: 'allowlist' },
      registeredToolCount: 1, errorCode: null,
    }
    const control = { status: () => status, setState: async () => status }
    registerConnector(parent.ctx, control)

    const otherRoot = await setup()
    registerConnector(createScope(otherRoot, { session: child }).ctx, control)
    expect(otherRoot.mcpConnectors.readStatus(owner)).toEqual([])
    expect(ctx.mcpConnectors.readStatus(child)).toEqual([])
    expect(ctx.mcpConnectors.readStatus(owner)).toEqual([status])

    await expect(ctx.mcpConnectors.setConnectorState(child, 'mcp:docs', 'reconnect'))
      .rejects.toMatchObject({ code: 'MCP_CONNECTOR_UNAVAILABLE' })
    await parent.dispose()
    expect(ctx.mcpConnectors.readStatus(owner)).toEqual([])
  })
})
