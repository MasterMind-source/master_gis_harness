import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import SessionStore from '@deepseek-ai/dsh-session'
import * as PointCloud from '../lib/index.js'

test('native registration rejects unsafe input and disposes cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pointcloud-native-')); const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(NativeToolExecutor); await ctx.plugin(LocalSubprocessRuntime); await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(undefined, { meta: { cwd: root } }); const agent = { id: session.id, session, ctx }
    const plugin = ctx.plugin(PointCloud, { python: process.env.GIS_TEST_PYTHON || '/usr/bin/python3', pdalBinary: '/usr/bin/pdal', workspaceRoot: root, maxFileBytes: 268435456, maxPoints: 5000000, maxOutputBytes: 536870912, timeoutMs: 30000 }); await plugin
    assert.equal(ctx.tools.schemas().filter(x => x.name === 'pointcloud.io').length, 1)
    const bad = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [{ type: 'tool-call', id: 'bad', name: 'pointcloud.io', arguments: JSON.stringify({ operation: 'inspect', input: '../escape.las', output_dir: 'out' }) }] })
    assert.equal(bad.results[0].result.isError, true)
    assert.match(bad.results[0].result.error?.message ?? '', /^PATH_DENIED: /)
    await plugin.dispose(); assert.equal(ctx.tools.schemas().filter(x => x.name === 'pointcloud.io').length, 0)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
