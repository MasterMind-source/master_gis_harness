/** Configuration for the separate reviewed trainer host. Free scripts cannot select this entry. */
import type ScheduleService from '@deepseek-ai/dsh-schedule'
import { SandboxError, superviseGpu } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { join } from 'node:path'
import { z } from 'zod'

/** Local build identities independently checked by the Linux supervisor. */
export const reviewedGpu = {
  image: 'sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8',
  linear_binary: '423d4c34bfaa59185f962b96d3861d9f72fea1bc7ed53c254bb0d4fdbc532146',
  yolo_detect: '8307a6ceb880e0a633f060e230cb3193228f253f28dff7c76ce00955ec0d5508',
  evaluationImage: 'sha256:3ee10cccd4e38f97aa7d2e931e436d7df59a7cb5eafcc1b333cc6b616ac601c3',
  evaluate_yolo: 'deb724494212cae1f37b3aae5ae9f1816ff0b107fa0a2817f8205c2e22e037c2',
} as const

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const detection = z.strictObject({
  size: z.literal([128, 256, 512, 640, 1024]), epochs: z.int().min(1).max(500),
  confidence: z.number().min(0.001).max(1), trainSha256: digest, valSha256: digest,
  pretrained: z.union([z.literal(false), digest]),
})

/** Only an immutable trainer may request a monitored device lease. No hardware isolation is implied. */
export const trainerConfig = z.strictObject({
  status: z.literal('APPROVED_TRAINER_SOFT_BUDGET'),
  trainerSha256: digest,
  detection: detection.optional(),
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
      const mode = parsed.data?.detection ? 'yolo_detect' : 'linear_binary'
      if (!parsed.success || image !== reviewedGpu.image || trainerSha256 !== reviewedGpu[mode] ||
        parsed.data.trainerSha256 !== trainerSha256) {
        throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
      }
      const taskId = z.uuidv4().parse(experimentId)
      const { status, allocatorFraction, nvmlLimitBytes, nvmlPollMs, cgroupRamBytes } = parsed.data
      const abort = new AbortController()
      const probe: ReturnType<Source['probe']> = { heartbeatAt: Date.now(), vramMiB: 0, oom: false }
      let watch: ReturnType<Watch> | undefined
      try {
        await superviseGpu({
          directory: join(root, taskId), ...(parsed.data.detection
            ? { mode: 'yolo_detect', detection: parsed.data.detection } : { mode: 'train' }),
          image, trainerSha256, timeoutMs,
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
