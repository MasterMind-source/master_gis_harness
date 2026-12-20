import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobEvent, JobView } from '@deepseek-ai/dsh-jobs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { GisJobView, type Config } from '../src/index.ts'

function fixture(config: Config = {}) {
  const id = SessionId('session-a')
  const agent = { id, session: { id } } as Agent
  const jobs: JobView[] = []
  const listener: ((event: JobEvent) => void)[] = []
  const registry = {
    list: vi.fn(() => [...jobs]),
    get: vi.fn((jobId: JobId) => {
      const found = jobs.find(job => job.id === jobId)
      if (!found) throw new Error(`unknown job ${jobId}`)
      return found
    }),
    kill: vi.fn((jobId: JobId) => {
      const job = jobs.find(item => item.id === jobId)
      if (!job) throw new Error(`unknown job ${jobId}`)
      return job.status === 'running' || job.status === 'stopping' ? 'requested' as const : 'already-finished' as const
    }),
    events: { subscribe: (_filter: unknown, callback: (event: JobEvent) => void) => { listener.push(callback); return () => {} } },
  }
  const ctx = new Context().extend({ jobs: registry, agents: { get: (session: SessionId) => session === id ? agent : undefined } })
  const service = new GisJobView(ctx, config)
  const add = (idValue: string, status: JobView['status'] = 'running'): JobView => {
    const job: JobView = { id: JobId(idValue), kind: 'test', label: 'task', owner: id, status, startedAt: 10, output: { total: 0, earliest: 0 } }
    jobs.push(job)
    return job
  }
  return { ctx, id, jobs, registry, listener, service, add }
}

describe('gis.job_view', () => {
  it('revalidates the live session and never lists a different owner', () => {
    const f = fixture()
    f.add('job-a')
    f.add('job-b')
    expect(f.service.list(f.id).items).toHaveLength(2)
    expect(() => f.service.list(SessionId('other'))).toThrow('live caller Session required')
    expect(f.registry.list).toHaveBeenCalledWith(f.id)
  })

  it('filters and pages with session/filter/snapshot-bound cursors', () => {
    const f = fixture()
    f.add('job-a')
    f.add('job-b', 'completed')
    const first = f.service.list(f.id, 'all', 1)
    expect(first.items[0]?.id).toBe('job-a')
    expect(first.nextCursor).toBeDefined()
    expect(f.service.list(f.id, 'all', 1, first.nextCursor).items[0]?.id).toBe('job-b')
    expect(f.service.list(f.id, 'terminal').items.map(item => item.id)).toEqual(['job-b'])
    expect(() => f.service.list(f.id, 'running', 1, first.nextCursor)).toThrow('stale or mismatched cursor')
    f.listener[0]?.({ type: 'progress', job: f.jobs[0]! })
    expect(() => f.service.list(f.id, 'all', 1, first.nextCursor)).toThrow('stale or mismatched cursor')
    expect(() => f.service.list(f.id, 'all', 101)).toThrow('pageSize')
  })

  it('keeps cancellation requested separate from confirmed settlement', () => {
    const f = fixture()
    const running = f.add('job-a')
    expect(f.service.cancel(f.id, running.id, 'stop')).toMatchObject({ outcome: 'requested', job: { status: 'running', cancel: { allowed: true } } })
    const done = f.add('job-done', 'completed')
    expect(f.service.cancel(f.id, done.id).outcome).toBe('already-finished')
    expect(f.registry.kill).toHaveBeenCalledWith(running.id, f.id, 'stop')
  })

  it('uses the first observed stop time and confirms only a killed job', () => {
    const f = fixture()
    const stopping = f.add('job-a', 'stopping')
    const complete = { ...f.add('job-b', 'completed'), finishedAt: 95 }
    f.jobs[1] = complete
    expect(f.service.list(f.id).items.map(job => job.cancel)).toEqual([{ allowed: true }, { allowed: false }])
    const now = vi.spyOn(Date, 'now').mockReturnValue(100)
    try {
      f.listener[0]?.({ type: 'stopping', job: stopping })
      now.mockReturnValue(110)
      f.listener[0]?.({ type: 'stopping', job: stopping })
      expect(f.service.list(f.id).items[0]?.cancel).toEqual({ allowed: true, requestedAt: 100 })
      f.jobs[0] = { ...stopping, status: 'completed', finishedAt: 115 }
      expect(f.service.list(f.id).items[0]?.cancel).toEqual({ allowed: false, requestedAt: 100 })
      f.jobs[0] = { ...stopping, status: 'killed', finishedAt: 120 }
      expect(f.service.list(f.id).items[0]?.cancel).toEqual({ allowed: false, requestedAt: 100, confirmedAt: 120 })
      f.listener[0]?.({ type: 'removed', job: f.jobs[0] })
      f.jobs[0] = stopping
      expect(f.service.list(f.id).items[0]?.cancel).toEqual({ allowed: true })
    } finally { now.mockRestore() }
  })

  it('projects explicit advisory/enforced budgets and linked result refs only', () => {
    const f = fixture({ jobViewMetadata: () => ({ budget: { memoryBytes: 1024, source: 'advisory' as const }, resultRefs: ['artifact:one'] }) })
    f.add('job-a')
    expect(f.service.list(f.id).items[0]).toMatchObject({ budget: { memoryBytes: 1024, source: 'advisory' }, resultRefs: ['artifact:one'] })
    const enforcedFixture = fixture({ jobViewMetadata: () => ({ budget: { cpuSeconds: 5, source: 'enforced' } }) })
    enforcedFixture.add('job-b')
    expect(enforcedFixture.service.list(enforcedFixture.id).items[0]?.budget).toEqual({ cpuSeconds: 5, source: 'enforced' })
  })

  it('keeps job and linked workflow settlements independent in the common status vocabulary', () => {
    const f = fixture({ jobViewMetadata: () => ({ workflowStopReason: 'error' }) })
    f.add('complete', 'completed')
    f.add('failed', 'failed')
    f.add('killed', 'killed')
    const items = f.service.list(f.id).items
    expect(items[0]).toMatchObject({ status: 'completed', commonStatus: 'SUCCEEDED',
      workflow: { commonStatus: 'FAILED', errorCode: 'WORKFLOW_ERROR' } })
    expect(items[1]).toMatchObject({ status: 'failed', commonStatus: 'FAILED', errorCode: 'JOB_FAILED' })
    expect(items[2]).toMatchObject({ status: 'killed', commonStatus: 'CANCELLED', errorCode: 'CANCELLED' })
  })

  it('rejects unknown jobs rather than claiming a missing settlement', () => {
    const f = fixture()
    expect(() => f.service.cancel(f.id, JobId('missing'))).toThrow('unknown job')
  })
})

it('binds protective stop to a live native trainer and exposes no restart operation', () => {
  const f = fixture()
  const trainer = f.add('trainer')
  expect(() => f.service.trainingGuard(SessionId('other'), trainer.id)).toThrow()
  const guard = f.service.trainingGuard(f.id, trainer.id)
  expect(Object.keys(guard).sort()).toEqual(['running', 'stop'])
  expect(guard.running()).toBe(true)
  expect(guard.stop('OOM').outcome).toBe('requested')
  expect(f.registry.kill).toHaveBeenCalledWith(trainer.id, f.id, 'OOM')
  f.jobs[0] = { ...trainer, status: 'killed' }
  expect(guard.running()).toBe(false)
  expect(() => f.service.trainingGuard(f.id, trainer.id)).toThrow()
})

it('flags invalid resource limits while preserving the native cancellation outcome', () => {
  const f = fixture({ jobViewMetadata: () => ({ budget: { memoryBytes: Number.POSITIVE_INFINITY, source: 'enforced' } }) })
  const job = f.add('budget-invalid')
  const item = f.service.list(f.id).items[0]
  expect(item).toMatchObject({ status: 'running', budgetStatus: 'invalid' })
  expect(item?.budget).toBeUndefined()
  expect(f.service.cancel(f.id, job.id)).toMatchObject({ outcome: 'requested', job: { budgetStatus: 'invalid' } })
})
