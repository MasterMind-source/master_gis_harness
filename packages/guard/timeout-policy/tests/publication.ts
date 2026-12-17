/** Exercise dispatch deadlines and caller cancellation around a real asynchronous tool body. */
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as timeoutPolicy from '../src/index.ts'

export async function publicationCall(
  mode: 'abort' | 'timeout' | 'publication',
  execute: (signal: AbortSignal, abort: () => void) => Promise<void>,
) {
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(timeoutPolicy)
    const caller = new AbortController()
    let post: ToolExecutionResult | undefined
    let published: ToolExecutionResult | undefined
    ctx.on('tools/post-execute', async (_exec, result, next) => {
      post = result
      const decision = await next()
      if (mode === 'publication') caller.abort()
      return decision
    })
    ctx.on('tools/result', (_exec, result) => { published = result })
    ctx.effect(() => ctx.tools.register(defineContentToolFixture({
      name: 'publish', description: 'Publish output', parameters: {},
      ...mode === 'timeout' ? { timeoutMs: 3000 } : {},
      async execute(_args, exec) {
        await execute(exec.signal, () => { caller.abort() })
        return [{ type: 'text', text: 'published' }]
      },
    })))
    const result = await executeToolFixture(ctx, {
      name: 'publish', arguments: {}, callId: ToolCallId('publish'), signal: caller.signal,
    })
    return { post, published, result }
  } finally {
    await ctx.fiber.dispose()
  }
}
