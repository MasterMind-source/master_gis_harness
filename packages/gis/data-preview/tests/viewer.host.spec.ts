import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { expect, it, vi } from 'vitest'
import GisDataPreview from '../src/index.ts'

it('requires a live matching Agent, Session and retained viewer grant even when a root service exists', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    const service = new GisDataPreview(ctx, { workspaceRoot: '/work', python: '/usr/bin/python3' })
    const scope = { workspaceRoot: '/work', sessionId: SessionId('owner') }
    const read = () => service.viewer3d(scope, 'runs/demo/viewer.html', 'a'.repeat(64), new AbortController().signal)
    const session = { id: scope.sessionId, header: { cwd: '/work' } }
    const agent = { ctx, id: session.id, session }
    const success = { ok: true, html: '<html></html>', sha256: 'a'.repeat(64) }
    const root = vi.fn(async () => success)
    const delivery = { deliver: vi.fn(async () => success) }
    const serviceFor = vi.fn((): typeof delivery | undefined => delivery)
    const get = vi.fn(() => agent)
    const denied = { ok: false, code: 'SESSION_DENIED' }
    ctx.provide('gisViewerDelivery', { deliver: root })
    expect(await read()).toEqual(denied)
    ctx.provide('agents', { get })
    ctx.provide('sessions', { get: () => session })
    expect(await read()).toEqual(denied)
    ctx.provide('agentPresets', { serviceFor })
    get.mockReturnValueOnce({ ...agent, session: { ...session } })
    expect(await read()).toEqual(denied)
    get.mockReturnValueOnce({ ...agent, id: SessionId('foreign') })
    expect(await read()).toEqual(denied)
    expect(serviceFor).not.toHaveBeenCalled()
    serviceFor.mockReturnValueOnce(undefined)
    expect(await read()).toEqual(denied)
    expect(await read()).toEqual(success)
    expect(serviceFor).toHaveBeenCalledWith(agent, 'gisViewerDelivery')
    delivery.deliver.mockImplementationOnce(async () => {
      get.mockReturnValueOnce({ ...agent })
      return success
    })
    expect(await read()).toEqual(denied)
    expect(root).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose() }
})
