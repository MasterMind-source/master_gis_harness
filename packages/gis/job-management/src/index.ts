/** Session-authorized host projection over the native background JobRegistry. @module */
import { GisStatus, type GisErrorCode } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { WorkflowStopReason } from '@deepseek-ai/dsh-workflow'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JobId, JobStatus, JobView } from '@deepseek-ai/dsh-jobs'

/** Optional producer-owned facts explicitly linked to a native JobId. */
export interface JobViewMetadata {
  /** Settlement of an explicitly linked workflow, independent of the job's own outcome. */
  workflowStopReason?: WorkflowStopReason
  /** Resource limits and whether the producer enforces them. */
  budget?: {
    /** CPU time budget in seconds. */
    cpuSeconds?: number
    /** Memory budget in bytes. */
    memoryBytes?: number
    /** Disk space budget in bytes. */
    diskBytes?: number
    /** Elapsed time budget in milliseconds. */
    wallTimeMs?: number
    /** Origin recorded for this registration. */
    source: 'enforced' | 'advisory' }
  /** Producer-linked result references, never inferred from output text. */
  resultRefs?: readonly string[]
}

/** Deployment adapter for explicitly linked producer metadata. */
export interface Config {
  /** Execution budget and engine details shown for jobs. */
  jobViewMetadata?: (session: SessionId, jobId: JobId) => JobViewMetadata | undefined
}
/** Optional metadata adapter; no default linkage is inferred. */
export const Config: z<Config> = z.object({ jobViewMetadata: z.function() })

const jobStates = {
  running: GisStatus.running, stopping: GisStatus.stopping, completed: GisStatus.succeeded,
  killed: GisStatus.cancelled, failed: GisStatus.failed,
} satisfies Record<JobStatus, GisStatus>

/**
 * Project a workflow settlement into the GIS job view.
 * @param reason - Native workflow settlement.
 * @returns GIS status and machine identity without parsing diagnostics.
 */
export function workflowOutcome(reason: WorkflowStopReason): { commonStatus: GisStatus; errorCode?: GisErrorCode } {
  return ({
    completed: { commonStatus: GisStatus.succeeded },
    cancelled: { commonStatus: GisStatus.cancelled, errorCode: 'CANCELLED' },
    error: { commonStatus: GisStatus.failed, errorCode: 'WORKFLOW_ERROR' },
  } as const)[reason]
}

/** Host-facing lifecycle vocabulary. */
export type JobViewState = JobStatus | 'unknown'
/** Filters supported by the bounded list endpoint. */
export type JobViewFilter = 'all' | 'running' | 'terminal'
/** One bounded UI job projection. */
export interface GisJobViewItem {
  id: JobId
  kind: string
  label: string
  status: JobViewState
  commonStatus: GisStatus
  errorCode?: GisErrorCode
  workflow?: ReturnType<typeof workflowOutcome>
  startedAt: number
  finishedAt?: number
  detail?: string
  cancel: {
    allowed: boolean
    /** Epoch ms when this service first observed the native stopping event. */
    requestedAt?: number
    /** Epoch ms when the native registry reported a killed outcome. */
    confirmedAt?: number
  }
  settlement: 'known' | 'reconcile_required'
  budget?: JobViewMetadata['budget']
  /** A producer supplied limits outside the supported numeric range or an invalid source. */
  budgetStatus?: 'invalid'
  resultRefs?: readonly string[]
}
/** A page of visible native jobs. */
export interface GisJobViewPage { items: readonly GisJobViewItem[]; nextCursor?: string }
/** The native cancellation outcome and current job projection. */
export interface GisJobCancelResult { outcome: 'requested' | 'already-finished'; job: GisJobViewItem }
/** Host-only control bound to one authorized native job. */
export interface TrainingGuard {
  running(): boolean
  stop(reason: string): GisJobCancelResult
}
/** UI projection service contract. */
export interface GisJobViewService {
  trainingGuard(session: SessionId, jobId: JobId): TrainingGuard
  list(session: SessionId, filter?: JobViewFilter, pageSize?: number, cursor?: string): GisJobViewPage
  cancel(session: SessionId, jobId: JobId, reason?: string): GisJobCancelResult
}

declare module '@deepseek-ai/cordis' {
  interface Context { gis: { job_view: GisJobViewService } }
}

/** Registered native service identity. */
export const name = 'gis-job-management'
/** Native JobRegistry and live Agent identity provider. */
export const inject = ['jobs', 'agents']
const terminal = new Set<JobStatus>(['completed', 'killed', 'failed'])
const MAX_CURSOR = 2048
const MAX_PAGE = 100
const MAX_DETAIL = 2048

interface CursorPayload { s: string; f: JobViewFilter; n: number; v: number; o: number }

/** Native Cordis service exposing bounded UI-only job reads and cancellation. */
export class GisJobView extends Service implements GisJobViewService {
  private readonly key = randomBytes(32)
  private revision = 0
  private readonly metadata: Config['jobViewMetadata']
  private readonly stoppingObservedAt = new Map<JobId, number>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'gis.job_view')
    this.metadata = config.jobViewMetadata
    ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'all' }, (event) => {
      this.revision += 1
      if (event.type === 'stopping' && !this.stoppingObservedAt.has(event.job.id)) {
        this.stoppingObservedAt.set(event.job.id, Date.now())
      }
      if (event.type === 'removed') this.stoppingObservedAt.delete(event.job.id)
    }))
  }

  list(session: SessionId, filter: JobViewFilter = 'all', pageSize = 50, cursor?: string): GisJobViewPage {
    const agent = this.authorize(session)
    const rawFilter = filter as string
    if (!['all', 'running', 'terminal'].includes(rawFilter)) throw new Error('invalid job filter')
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE) throw new Error(`pageSize must be 1..${MAX_PAGE}`)
    const offset = cursor === undefined ? 0 : this.readCursor(cursor, session, filter, pageSize)
    const rows = this.ctx.jobs.list(agent.id)
      .filter(job => filter === 'all' || (filter === 'running' ? job.status === 'running' || job.status === 'stopping' : terminal.has(job.status)))
    const page = rows.slice(offset, offset + pageSize).map(job => this.project(session, job))
    return {
      items: page,
      ...(offset + page.length < rows.length
        ? { nextCursor: this.writeCursor({ s: session, f: filter, n: pageSize, v: this.revision, o: offset + page.length }) }
        : {}),
    }
  }

  cancel(session: SessionId, jobId: JobId, reason?: string): GisJobCancelResult {
    const agent = this.authorize(session)
    if (reason !== undefined && (reason.length > 512 || reason.includes('\0'))) throw new Error('reason must be at most 512 characters')
    return this.stopOwned(session, jobId, agent.id, reason)
  }

  private stopOwned(session: SessionId, jobId: JobId, owner: Agent['id'], reason?: string): GisJobCancelResult {
    const outcome = this.ctx.jobs.kill(jobId, owner, reason)
    const job = this.ctx.jobs.get(jobId, owner)
    return { outcome, job: this.project(session, job) }
  }

  /**
   * Pin cancellation authority to the registered owner before monitoring begins.
   * @param session - Live caller Session.
   * @param jobId - Native trainer registration.
   * @returns A status probe and protective stop, with no start or retry operation.
   */
  trainingGuard(session: SessionId, jobId: JobId): TrainingGuard {
    const owner = this.authorize(session).id
    const running = () => this.ctx.jobs.get(jobId, owner).status === 'running'
    if (!running()) throw new Error('Trainer must be running')
    return {
      running,
      stop: reason => this.stopOwned(session, jobId, owner, reason),
    }
  }

  private authorize(session: SessionId): Agent {
    const agent = this.ctx.agents.get(session)
    if (agent === undefined || agent.id !== session || agent.session.id !== session) throw new Error('live caller Session required')
    return agent
  }

  private project(session: SessionId, job: JobView): GisJobViewItem {
    const meta = this.metadata?.(session, job.id)
    const budget = meta?.budget
    const validBudget = budget !== undefined && ['enforced', 'advisory'].includes(budget.source)
      && [budget.cpuSeconds, budget.memoryBytes, budget.diskBytes, budget.wallTimeMs]
        .every(limit => limit === undefined || (Number.isFinite(limit) && limit > 0))
    const live = job.status === 'running' || job.status === 'stopping'
    const requestedAt = this.stoppingObservedAt.get(job.id)
    const confirmedAt = job.status === 'killed' ? job.finishedAt : undefined
    return {
      id: job.id, kind: job.kind, label: job.label,
      status: job.status, commonStatus: jobStates[job.status], startedAt: job.startedAt,
      ...(job.status === 'failed' ? { errorCode: 'JOB_FAILED' as const } :
        job.status === 'killed' ? { errorCode: 'CANCELLED' as const } : {}),
      ...(meta?.workflowStopReason ? { workflow: workflowOutcome(meta.workflowStopReason) } : {}),
      ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
      ...(job.detail !== undefined
        ? { detail: job.detail.slice(0, MAX_DETAIL) }
        : job.progress !== undefined ? { detail: job.progress.slice(0, MAX_DETAIL) } : {}),
      cancel: { allowed: live, ...(requestedAt !== undefined ? { requestedAt } : {}), ...(confirmedAt !== undefined
        ? { confirmedAt } : {}) },
      settlement: 'known',
      ...(validBudget ? { budget: { ...budget } } : budget ? { budgetStatus: 'invalid' as const } : {}),
      ...(meta?.resultRefs !== undefined ? { resultRefs: meta.resultRefs.slice(0, 32).map(ref => ref.slice(0, 1024)) } : {}),
    }
  }

  private writeCursor(payload: CursorPayload): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const signature = createHmac('sha256', this.key).update(body).digest('base64url')
    return `${body}.${signature}`
  }

  private readCursor(cursor: string, session: SessionId, filter: JobViewFilter, pageSize: number): number {
    if (cursor.length > MAX_CURSOR) throw new Error('invalid cursor')
    const [body, signature, extra] = cursor.split('.')
    if (!body || !signature || extra !== undefined) throw new Error('invalid cursor')
    const expected = createHmac('sha256', this.key).update(body).digest()
    let supplied: Buffer
    try { supplied = Buffer.from(signature, 'base64url') } catch { throw new Error('invalid cursor') }
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) throw new Error('invalid cursor')
    let payload: CursorPayload
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload } catch { throw new Error('invalid cursor') }
    if (payload.s !== session || payload.f !== filter || payload.n !== pageSize || payload.v !== this.revision || !Number.isSafeInteger(payload.o) || payload.o < 0) throw new Error('stale or mismatched cursor')
    return payload.o
  }
}

/** Register the native host projection service; it adds no model tools. */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(() => {
    new GisJobView(ctx, config)
    return () => {}
  })
}
/** Cordis named-plugin export. */
export const Plugin = { name, inject, Config, apply }
