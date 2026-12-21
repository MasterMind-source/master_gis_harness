import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import GisDataPreview from '@deepseek-ai/dsh-gis-data-preview'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session'
import Tools from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import Activation from '../src/index.ts'

const probe = vi.hoisted(() => vi.fn(async () => JSON.stringify({ status: 'ready', python: '3.14.0', version: '1.0.0' })))
vi.mock('@deepseek-ai/dsh-gis-sandbox-runner', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-gis-sandbox-runner')>(), runStaged: probe,
}))

it('delivers a mounted viewer only to its live owner and rejects reads across revocation', async () => {
  const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'gis-viewer-'))
  const ctx = new Context()
  try {
    const inherited = {}
    ctx.provide('gisViewerDelivery', inherited)
    ctx.provide('systemPrompt', { tools() {} })
    ctx.provide('sandboxPolicy', {})
    await ctx.plugin(SessionStore)
    await ctx.plugin(Tools)
    function createAgent() {
      const session = ctx.sessions.create(undefined, { meta: { cwd: workspaceRoot } })
      const agent = { ctx, id: session.id, session }
      agent.ctx = createScope(ctx, agent).ctx
      return agent
    }
    const agent = createAgent()
    const other = createAgent()
    ctx.provide('agents', { get: (id: string) => [agent, other].find(item => item.id === id) })
    const preview = new GisDataPreview(ctx, { workspaceRoot, python: process.execPath })
    const activation = new Activation(ctx, {
      schemaVersion: 1, revision: 'viewer',
      entries: [{ id: 'gis-3d-web', requires: [], optional: [], binding: null, readiness: 'not-required' }],
    })
    const name = 'three_d.web.prepare_viewer'
    let revoked = false
    const owner = activation.createAgentMount(agent, {
      deferred: [name], isRevoked: () => revoked,
      async load(specifier) {
        return {
          plugin: await import(specifier) as Plugin,
          config: { workspaceRoot, inputs: [{
            path: 'assets/model.glb', sha256: '0'.repeat(64), objectId: 'fixture', frameId: 'LOCAL:model',
            originM: [0, 0, 0], allowPreviewCopy: false, attribution: 'fixture', source: 'test',
            sourceVersion: '1', terms: 'test',
          }] },
        }
      },
    })
    await owner.stage([name])
    await owner.stage([name])
    expect(probe).toHaveBeenCalledTimes(1)
    expect(ctx.tools.get(name, agent)).toBeDefined()
    expect(ctx.get('gisViewerDelivery')).toBe(inherited)
    const ref = 'runs/demo/viewer.html'
    const path = join(workspaceRoot, ref)
    const html = '<html>Offline viewer</html>'
    const sha256 = createHash('sha256').update(html).digest('hex')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, html)
    const identity = await lstat(path, { bigint: true })
    const service = activation.serviceFor(agent, 'gisViewerDelivery') as {
      record(path: string, session: string, digest: string, file: typeof identity): void
    }
    service.record(ref, agent.id, sha256, identity)
    const read = (sessionId = agent.id) => preview.viewer3d({ workspaceRoot, sessionId }, ref, sha256, AbortSignal.timeout(5000))
    const denied = { ok: false, code: 'SESSION_DENIED' }
    expect(await read()).toEqual({ ok: true, html, sha256 })
    expect(activation.serviceFor(other, 'gisViewerDelivery')).toBeUndefined()
    expect(await read(other.id)).toEqual(denied)
    revoked = true
    expect(await read()).toEqual(denied)
    revoked = false
    const pending = read()
    const cleanup = owner.revoke()
    expect(activation.serviceFor(agent, 'gisViewerDelivery')).toBeUndefined()
    expect(await read()).toEqual(denied)
    expect(await pending).toEqual(denied)
    await cleanup
    await owner.dispose()
    expect(activation.serviceFor(agent, 'gisViewerDelivery')).toBeUndefined()
    expect(ctx.tools.get(name, agent)).toBeUndefined()
    expect(ctx.get('gisViewerDelivery')).toBe(inherited)
  } finally {
    try { await ctx.fiber.dispose() }
    finally { await rm(workspaceRoot, { recursive: true, force: true }) }
  }
})
