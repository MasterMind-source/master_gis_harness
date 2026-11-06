/** Real local provider execution, deadlines, output caps, and cancellation quiescence. */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { previewRunner } from '../src/runner.ts'
const python = process.argv[2]!
const ctx = new Context()
try {
  await ctx.plugin(LocalSubprocessRuntime)
  const runner = previewRunner(ctx.subprocess, python, process.cwd())
  assert.equal((await runner.run(['-I', '-c', 'print("native")'], { signal: new AbortController().signal, timeoutMs: 5000 })).trim(), 'native')
  await assert.rejects(runner.run(['-I', '-c', 'import time; time.sleep(30)'], { signal: new AbortController().signal, timeoutMs: 100 }), { code: 'TIMEOUT' })
  const controller = new AbortController()
  const pending = runner.run(['-I', '-c', 'import time; time.sleep(30)'], { signal: controller.signal, timeoutMs: 5000 })
  controller.abort()
  await assert.rejects(pending, { code: 'CANCELLED' })
  await assert.rejects(runner.run(['-I', '-c', 'print("a"*1100000)'], { signal: new AbortController().signal, timeoutMs: 5000 }), { code: 'RENDER_FAILED' })
  console.log('native subprocess execution, timeout, cancellation, and stdout cap passed')
} finally { await ctx.fiber.dispose() }
