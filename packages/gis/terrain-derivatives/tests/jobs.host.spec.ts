import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import JobController, { type JobFollowFrame } from '@deepseek-ai/dsh-api-job-controller'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import { createScope } from '@deepseek-ai/dsh-scope'
import Tools, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, expect, it } from 'vitest'
import * as terrain from '../src/index.ts'
import { runTerrainJob } from '../src/jobs.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function host() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  ctx.jobs.attachController('test-model-control')
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(JobController, { observeFlushMs: 1 })
  return ctx
}

async function register(ctx: Context, session: Session) {
  await ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
}

const exec = (): ToolRunContext => ({ signal: new AbortController().signal,
  callId: 'terrain-fixture' as ToolRunContext['callId'],
  rootCallId: 'terrain-fixture' as ToolRunContext['rootCallId'] } as ToolRunContext)

it('recovers one interrupted terrain job when mounted after Agent creation, including after remount', async () => {
  const ctx = await host()
  const session = ctx.sessions.create()
  await register(ctx, session)
  const { promise: cleanup, resolve: finishCleanup } = Promise.withResolvers<undefined>()
  const task = runTerrainJob(ctx.jobs, session, exec(), async (signal, progress) => {
    progress('Running GDAL terrain derivatives')
    await cleanup
    signal.throwIfAborted()
    return {}
  })
  const settled = task.then(() => undefined, (error: unknown) => error)
  await Promise.resolve()
  try {
    const rows = ctx.jobController.list({ sessionId: session.id }, AbortSignal.timeout(5000))[Symbol.asyncIterator]()
    try {
      const first = await rows.next()
      if (first.done || !first.value.jobs[0]) throw new Error('Missing running job')
      const running = first.value.jobs[0]
      expect(running).toMatchObject({ kind: 'terrain', status: 'running', progress: 'Running GDAL terrain derivatives' })
      expect(ctx.jobController.kill({ sessionId: session.id, jobId: running.id })).toEqual({ outcome: 'requested' })
      const stopping = await rows.next()
      if (stopping.done) throw new Error('Missing cancellation')
      expect(stopping.value.jobs[0]).toMatchObject({ status: 'stopping' })
      const restart = await host()
      restart.provide('systemPrompt', { tools() {} })
      restart.provide('sandboxPolicy', {})
      await restart.plugin(Tools)
      const resumed = restart.sessions.prepare(session.id, {
        seed: [...session.snapshotEvents()], eventState: 'shared-frozen', meta: session.header,
        inheritedEventCount: session.inheritedEventCount,
      })
      restart.effect(() => restart.sessions.enter(resumed))
      restart.sessions.announce(resumed)
      const agent = { id: resumed.id, session: resumed, status: 'idle', ctx: restart } as Agent
      Object.assign(agent, { ctx: createScope(restart, agent).ctx })
      await restart.agents.register(agent)
      const activation = new Activation(restart, {
        schemaVersion: 1, revision: 'terrain',
        entries: [{ id: 'gis-terrain-derivatives', requires: [], optional: [], binding: null, readiness: 'not-required' }],
      })
      const owner = activation.createAgentMount(agent, {
        deferred: ['terrain.derive'], isRevoked: () => false,
        async load() {
          return { plugin: terrain, config: {
            python: process.execPath, trustedRoots: [process.cwd()], gdalVersion: '3.9.0', maxFileBytes: 1024,
            maxCells: 100, maxOutputBytes: 1024, memoryBytes: 2 ** 30, timeoutMs: 1000,
          } }
        },
      })
      expect(restart.jobs.list(resumed.id)).toHaveLength(0)
      await owner.stage(['terrain.derive'])
      expect(restart.jobs.list(resumed.id)).toHaveLength(1)
      await owner.revoke()
      await owner.stage(['terrain.derive'])
      expect(restart.jobs.list(resumed.id)).toHaveLength(1)
      const recovery = restart.jobs.list(resumed.id)[0]!
      await restart.jobs.wait(recovery.id, 1000, resumed.id)
      const recovered = restart.jobController.list({ sessionId: resumed.id }, AbortSignal.timeout(5000))[Symbol.asyncIterator]()
      try {
        const resumedRow = await recovered.next()
        if (resumedRow.done) throw new Error('Missing recovery')
        expect(resumedRow.value.jobs[0]).toMatchObject({ kind: 'terrain-reconcile', status: 'failed',
          detail: 'reconcile-on-restart', label: 'Interrupted terrain job ' + running.id })
      } finally { await recovered.return?.() }
      finishCleanup(undefined)
      expect(await settled).toMatchObject({ name: 'AbortError' })
      const observation = ctx.jobController.follow({ sessionId: session.id, jobId: running.id }, AbortSignal.timeout(5000))
      const frames: JobFollowFrame[] = []
      for await (const frame of observation) frames.push(frame)
      expect(frames.flatMap(frame => frame.type === 'output' ? frame.chunks.map(chunk => chunk.text) : []))
        .toEqual(['accepted\n', 'stopping\n', 'terminated\n'])
      const terminated: unknown = expect.stringContaining('terminated')
      expect(frames.at(-1)).toMatchObject({
        type: 'status', job: { status: 'killed', detail: terminated },
      })
    } finally { await rows.return?.() }
  } finally {
    finishCleanup(undefined)
    await settled
  }
})
