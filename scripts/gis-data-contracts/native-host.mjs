import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'

/** Start the native tool services for a writable Session workspace. */
export async function nativeHost(t, workspaceRoot) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(SandboxPolicy, { workspaceRoot, mode: 'workspace-write' })
  return ctx
}

/** Execute registered native tools and assert success or a specific refusal. */
export function toolCaller(ctx, workspaceRoot, sessionName) {
  const session = ctx.sessions.create(sessionName, { meta: { cwd: workspaceRoot } })
  const agent = { id: session.id, session, ctx }
  let id = 0
  return async function call(name, args, refusal) {
    assert(ctx.tools.schemas().some(tool => tool.name === name), name)
    const reply = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(25000),
      calls: [{ type: 'tool-call', id: sessionName + '-' + (++id), name, arguments: JSON.stringify(args) }],
    })
    const { result } = reply.results[0]
    if (refusal) {
      assert.equal(result.isError, true, JSON.stringify(result))
      assert.equal(result.value, undefined)
      assert.match(JSON.stringify(result.content), refusal)
      return
    }
    assert.equal(result.isError, false, JSON.stringify(result.content))
    return result.value
  }
}
