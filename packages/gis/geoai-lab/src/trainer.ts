/** Configuration for the separate reviewed trainer host. Free scripts cannot select this entry. */
import type ScheduleService from '@deepseek-ai/dsh-schedule'
import { SandboxError, superviseGpu } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { join } from 'node:path'
import { z } from 'zod'

/** Only an immutable trainer may request a monitored device lease. No hardware isolation is implied. */
export const trainerConfig = z.strictObject({
  status: z.literal('APPROVED_TRAINER_SOFT_BUDGET'),
  trainerSha256: z.string().regex(/^[a-f0-9]{64}$/),
  allocatorFraction: z.number().positive().max(1),
  nvmlLimitBytes: z.int().positive(),
  nvmlPollMs: z.int().positive().max(100),
  cgroupRamBytes: z.int().positive().max(5 * 2 ** 30),
  swapBytes: z.literal(0),
  mountTestVolume: z.literal(false),
  onOvershootOrOom: z.literal('KILL_TREE_IMMEDIATELY'),
  onMonitorLoss: z.literal('QUARANTINE_DEVICE'),
  releaseAfter: z.literal('NVML_CONTEXT_ZERO'),
})

/** The host checks the trainer digest against its own allowlist before admitting a job. */
export interface ApprovedTrainer {
  /**
   * @param config - Verified fixed trainer and monitoring policy.
   * @param experimentId - Reviewed experiment with no test mount or user code.
   * @param signal - Job cancellation.
   * @returns Resolves after termination and device settlement, or rejects on unsafe state.
   */
  run(config: z.infer<typeof trainerConfig>, experimentId: string, signal: AbortSignal): Promise<void>
}

type Watch = NonNullable<ScheduleService['batches']>['watchTraining']
type Source = Parameters<Watch>[1]
const eventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('lease'), directory: z.string(), budget: z.int().positive() }),
  z.object({ event: z.literal('sample'), used: z.int().nonnegative() }),
  z.object({ event: z.literal('settled'), failure: z.string().nullable(), exitCode: z.int() }),
])

/** Bind reviewed image identity and the durable batch monitor outside the model's authority.
 * @param host - Operator-managed directory, image ID, fixed worker digest, timeout and batch service.
 * @returns A trainer restricted to one UUID-named experiment directory per task.
 */
export function approvedTrainer(host: {
  root: string
  image: string
  trainerSha256: string
  timeoutMs: number
  batches: { watchTraining: Watch }
  monitoring: Omit<Parameters<Watch>[0], 'directory' | 'taskId' | 'vramStopMiB'>
  report: Source['report']
}): ApprovedTrainer {
  const { root, image, trainerSha256, timeoutMs } = host
  return {
    async run(input, experimentId, signal) {
      const parsed = trainerConfig.safeParse(input)
      if (!parsed.success || parsed.data.trainerSha256 !== trainerSha256) {
        throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
      }
      const taskId = z.uuidv4().parse(experimentId)
      const { status, allocatorFraction, nvmlLimitBytes, nvmlPollMs, cgroupRamBytes } = parsed.data
      const abort = new AbortController()
      const probe: ReturnType<Source['probe']> = { heartbeatAt: Date.now(), vramMiB: 0, oom: false }
      let watch: ReturnType<Watch> | undefined
      try {
        await superviseGpu({
          directory: join(root, taskId), mode: 'train', image, trainerSha256, timeoutMs,
          status, allocatorFraction, nvmlLimitBytes, nvmlPollMs, cgroupRamBytes,
        }, AbortSignal.any([signal, abort.signal]), (raw) => {
          const event = eventSchema.parse(raw)
          if (watch && !watch.active && !abort.signal.aborted) throw new SandboxError('WATCHDOG_LOST')
          probe.heartbeatAt = Date.now()
          if (event.event === 'lease') {
            watch = host.batches.watchTraining({ ...host.monitoring, taskId, directory: event.directory,
              vramStopMiB: Math.ceil(event.budget / 2 ** 20) }, {
              report: host.report, probe: () => probe,
              job: {
                running: () => probe.exitCode === undefined,
                stop: (reason) => {
                  abort.abort(reason)
                  return { outcome: 'requested' }
                },
              },
            })
          } else if (event.event === 'sample') {
            probe.vramMiB = event.used / 2 ** 20
          } else {
            probe.oom = event.failure === 'OOM'
            if (event.failure === 'VRAM') probe.vramMiB = Number.POSITIVE_INFINITY
            watch?.check()
            probe.exitCode = event.exitCode
            watch?.close()
          }
        })
      } finally {
        watch?.close()
      }
    },
  }
}
