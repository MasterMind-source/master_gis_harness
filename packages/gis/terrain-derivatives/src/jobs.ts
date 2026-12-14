import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { JobOutcome, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    terrain: 'terrain'
    'terrain-reconcile': 'terrain-reconcile'
  }
}

/** Associate foreground tool execution with the native Session job roster. */
export function runTerrainJob<T>(jobs: JobRegistry, session: Session, exec: ToolRunContext,
  run: (signal: AbortSignal, progress: (line: string) => void) => Promise<T>): Promise<T & { jobId: string }> {
  exec.signal.throwIfAborted()
  let result!: Promise<T>
  const jobId = jobs.start({
    kind: 'terrain', label: 'Terrain derivatives', owner: session.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
    run(job) {
      const controller = new AbortController()
      let cancelling = false
      const cancel = () => {
        if (cancelling) return
        cancelling = true
        job.append('accepted\n', { channel: 'log' })
        job.updateProgress('stopping')
        job.append('stopping\n', { channel: 'log' })
        controller.abort()
      }
      // Start after registration commits. While cancellation unwinds, the native
      // registry projects stopping and keeps the worker's teardown joinable.
      result = Promise.resolve().then(() => run(controller.signal, (line) => {
        if (!cancelling) job.updateProgress(line)
      }))
      const forward = () => { jobs.kill(job.id, session.id) }
      exec.signal.addEventListener('abort', forward, { once: true })
      const done: Promise<JobOutcome> = result.then<JobOutcome, JobOutcome>(
        () => ({ status: 'completed' }),
        (error: unknown) => {
          if (cancelling && error instanceof Error && (error.name === 'AbortError' || error.message.startsWith('CANCELLED:'))) {
            job.append('terminated\n', { channel: 'log' })
            return { status: 'killed', detail: 'terminated' }
          }
          return { status: 'failed', detail: cancelling ? 'Cancellation outcome requires reconciliation' : 'Terrain processing failed' }
        },
      ).finally(() => exec.signal.removeEventListener('abort', forward))
      return { cancel, done }
    },
  })
  if (exec.signal.aborted) jobs.kill(jobId, session.id)
  return result.then(value => ({ ...value, jobId }))
}

const recoveryState = z.object({ owner: z.string(), interrupted: z.array(z.string()).max(32) })

/** Host-only durable projection driven by native lifecycle events. */
export const terrainRecovery: ProjectionDefinition<'gisTerrainRecovery', z.infer<typeof recoveryState>> = {
  key: 'gisTerrainRecovery',
  stateSchema: recoveryState,
  stateVersion: 1,
  init: header => ({ owner: header.id, interrupted: [] }),
  apply(state, event) {
    if (event.type === 'job/registered' && event.data.owner === state.owner && event.data.kind === 'terrain') {
      return { ...state, interrupted: [...state.interrupted, event.data.jobId].slice(-32) }
    }
    if (event.type === 'job/settled' && event.data.owner === state.owner && state.interrupted.includes(event.data.jobId)) {
      return { ...state, interrupted: state.interrupted.filter(id => id !== event.data.jobId) }
    }
    return state
  },
}

/** Project interrupted historical work through the native controller on Session reload. */
export function reconcileTerrainJobs(jobs: JobRegistry, session: Session, interrupted: readonly string[]) {
  const visible = jobs.list(session.id)
  for (const previous of interrupted) {
    const label = 'Interrupted terrain job ' + previous
    if (visible.some(job => job.id === previous || job.label === label)) continue
    jobs.start({
      owner: session.id, kind: 'terrain-reconcile', label,
      run(job) {
        job.append('reconcile-on-restart\n', { channel: 'log' })
        return { cancel() {}, done: Promise.resolve({ status: 'failed', detail: 'reconcile-on-restart' }) }
      },
    })
  }
}
