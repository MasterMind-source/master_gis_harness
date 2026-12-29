import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SandboxError, publishArtifacts, runStaged } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply } from '../src/index.ts'

vi.mock(import('@deepseek-ai/dsh-gis-sandbox-runner'), async original => ({
  ...await original(), runStaged: vi.fn(), publishArtifacts: vi.fn(),
}))

it('preserves admission and execution failures while classifying invalid worker output as QC', async () => {
  const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'colmap-runner-test-'))
  onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }))
  const runs = join(workspaceRoot, 'runs')
  await mkdir(runs)
  await mkdir(join(workspaceRoot, 'assets'))
  const images = await Promise.all(['first', 'second'].map(async (bytes) => {
    const path = `assets/${bytes}.jpg`
    await writeFile(join(workspaceRoot, path), bytes)
    return { path, sha256: createHash('sha256').update(bytes).digest('hex') }
  }))
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const register = vi.fn((_tool: ToolDefinition) => () => {})
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('tools', { register })
  ctx.provide('sessions', { get: () => session })
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) })
  vi.mocked(runStaged).mockResolvedValueOnce(JSON.stringify({ status: 'ready', build: 'fixture', sqlite: '3.50.0' }))
  await apply(ctx, { workspaceRoot, runtimeRoot: workspaceRoot + '-runtime', datasets: [{
    id: 'approved', images, source: 'fixture', license: 'CC0',
    camera: { width: 100, height: 100, fx: 100, fy: 100, cx: 50, cy: 50 },
  }] })
  const tool = register.mock.calls[0]?.[0]
  if (!tool) throw new Error('COLMAP tool was not registered')
  const execute = (signal = new AbortController().signal) => tool.execute(
    { dataset_ref: 'approved', output_name: 'report' },
    { agent: { id: session.id, session }, callId: 'call', signal } as ToolRunContext,
  )
  const busy = new SandboxError('RESOURCE_BUSY', {
    ok: false, code: 'RESOURCE_BUSY', activeLeases: { reserved: 0, running: 1, quarantined: 0 },
    requested: { cpuThreads: 1, ramMiB: 512 }, available: { cpuThreads: 1, ramMiB: 128 },
  })
  const caller = new AbortController()
  vi.mocked(runStaged).mockImplementationOnce(async () => {
    caller.abort()
    throw busy
  })
  await expect(execute(caller.signal)).rejects.toBe(busy)
  expect(SandboxError.isResourceBusy(busy)).toBe(true)
  expect(busy).toMatchObject({ phase: 'admission', retryable: false, denial: { code: 'RESOURCE_BUSY' } })

  for (const error of [new SandboxError('CHECK_GIS_HOST_PYTHON'), new SyntaxError('Invalid sandbox protocol reply')]) {
    vi.mocked(runStaged).mockRejectedValueOnce(error)
    await expect(execute()).rejects.toBe(error)
  }
  for (const invalid of ['{', '{}']) {
    vi.mocked(runStaged).mockResolvedValueOnce(invalid)
    await expect(execute()).rejects.toMatchObject({ code: 'OUTPUT_QC_FAILED' })
  }
  expect(publishArtifacts).not.toHaveBeenCalled()
  expect(await readdir(runs)).toEqual([])
})
