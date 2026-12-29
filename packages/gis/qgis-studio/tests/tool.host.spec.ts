import { tmpdir } from 'node:os'
import { ToolArgsError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { QgisStudio } from '../src/index.ts'
import { StudioError } from '../src/protocol.ts'
import { handoverTool } from '../src/tool.ts'

const execution = {
  agent: { session: { id: 'owner', header: { cwd: tmpdir() } } }, signal: new AbortController().signal,
} as ToolRunContext

it('reports invalid action arguments and worker expressions as argument errors', async () => {
  const studio = new QgisStudio()
  onTestFinished(() => studio.dispose())
  const tool = handoverTool(studio)
  await expect(tool.execute({ action: 'open' }, execution)).rejects.toBeInstanceOf(ToolArgsError)
  await expect(tool.execute({ action: 'status', projectId: 'project' }, execution)).rejects.toBeInstanceOf(ToolArgsError)

  vi.spyOn(studio, 'current').mockImplementation(() => { throw new StudioError('INVALID_EXPRESSION') })
  await expect(tool.execute({ action: 'interact' }, execution)).rejects.toBeInstanceOf(ToolArgsError)
})

it('preserves the Studio error, Broker details and causes for execution failures', async () => {
  const studio = new QgisStudio()
  onTestFinished(() => studio.dispose())
  const tool = handoverTool(studio)
  const broker = Object.assign(new Error('Resource Broker could not verify the lease'), { code: 'STALE_LEASE' })
  const worker = Object.assign(new Error('Preview process unavailable'), { code: 'PROCESS_FAILED' })
  vi.spyOn(studio, 'requireTrustedWorkspace').mockResolvedValue(undefined)
  const current = vi.spyOn(studio, 'current')
  for (const error of [new StudioError('CRASH', { cause: worker }), new StudioError('MODE_A_FAILED', { cause: broker }), broker]) {
    current.mockImplementationOnce(() => { throw error })
    await expect(tool.execute({ action: 'status' }, execution)).rejects.toBe(error)
  }
})
