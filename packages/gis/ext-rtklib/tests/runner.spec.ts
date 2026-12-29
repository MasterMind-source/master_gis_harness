import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SandboxError, publishArtifacts, runStaged } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import profile from '../src/backend-profile.json' with { type: 'json' }
import { apply } from '../src/index.ts'

vi.mock(import('@deepseek-ai/dsh-gis-sandbox-runner'), async original => ({
  ...await original(), runStaged: vi.fn(), publishArtifacts: vi.fn(), usesOci: () => true,
}))

it('preserves admission and execution failures while classifying invalid worker output as QC', async () => {
  const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'rtklib-runner-test-'))
  onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }))
  const runs = join(workspaceRoot, 'runs')
  await mkdir(runs)
  await mkdir(join(workspaceRoot, 'assets'))
  const writeInput = async (name: string) => {
    const path = `assets/${name}`
    await writeFile(join(workspaceRoot, path), name)
    return { path, sha256: createHash('sha256').update(name).digest('hex') }
  }
  const observation = await writeInput('rover.05o')
  const navigation = await writeInput('broadcast.05n')
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const register = vi.fn((_tool: ToolDefinition) => () => {})
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('tools', { register })
  ctx.provide('sessions', { get: () => session })
  ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) })
  vi.mocked(runStaged).mockResolvedValueOnce(JSON.stringify({ status: 'ready', version: profile.version, python: '3.14.0' }))
  await apply(ctx, { workspaceRoot, backendPath: join(workspaceRoot, 'rnx2rtkp'), datasets: [{
    id: 'approved', station: 'fixture', observation, navigation, source: 'fixture', sourceVersion: '1', terms: 'CC0',
  }] })
  const tool = register.mock.calls[0]?.[0]
  if (!tool) throw new Error('RTKLIB tool was not registered')
  const execute = (signal = new AbortController().signal) => tool.execute(
    { dataset: 'approved', output: 'runs/report' },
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

  for (const error of [new SandboxError('OCI_ENGINE_MISSING'), new SyntaxError('Invalid sandbox protocol reply')]) {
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
