/** Configuration for the separate reviewed trainer host. Free scripts cannot select this entry. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type ScheduleService from '@deepseek-ai/dsh-schedule'
import { SandboxError, superviseGpu, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { HardwareDevice } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { driverRegistry, pixelRegression, pixelRegressionUnit } from './driver-registry.ts'

export { driverRegistry }
export { evaluatePublishedArtifact, scoreHoldout } from './evaluation.ts'

/** Local build identities independently checked by the Linux supervisor. */
export const reviewedGpu = {
  image: 'sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8',
  linear_binary: '423d4c34bfaa59185f962b96d3861d9f72fea1bc7ed53c254bb0d4fdbc532146',
  vision: '57123f4e2b6333c26c86c14d4b2cffbf04f8d1f3e992bf6cd803231871d3a69b',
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

const uuid = z.string().regex(/^GPU-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)

/** Report whether inventory shows a candidate for direct UUID training.
 * @param devices - Detected CUDA devices.
 * @param occupied - Observed busy or quarantined UUIDs.
 * @returns Advisory status. The supervisor verifies leases, telemetry, the image and driver at execution.
 */
export function directUuidTrainerStatus(devices: readonly HardwareDevice[], occupied: ReadonlySet<string>):
  'requires_host_verification' | 'no_available_cuda_uuid' {
  const candidate = devices.some(device => !device.migEnabled && !occupied.has(device.uuid) && uuid.safeParse(device.uuid).success)
  return candidate ? 'requires_host_verification' : 'no_available_cuda_uuid'
}

const asset = z.string().max(240).regex(/^assets\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.npy$/)
const epochs = z.int().min(1).max(500)
const ram = z.int().positive().max(5 * 2 ** 30)
const cpu = z.strictObject({
  status: z.literal('APPROVED_CPU_TRAINER'), trainerSha256: z.literal(driverRegistry.linear_binary.trainerSha256),
  cgroupRamBytes: ram,
  driver: z.strictObject({ id: z.literal('linear_binary'), trainSha256: digest, epochs }),
})

const tileSize = z.literal([64, 128, 256, 512, 640, 768, 1024])
const batchSize = z.int().min(1).max(16)
const accumulation = z.int().min(1).max(64)

function visionFields<const Id extends Exclude<keyof typeof driverRegistry, 'linear_binary'>>(id: Id) {
  const { task, framework, backbone } = driverRegistry[id]
  return {
    id: z.literal(id), task: z.literal(task), framework: z.literal(framework), backbone: z.literal(backbone),
    backend: z.literal('cuda'), uuid, epochs, maxSteps: z.int().min(1).max(100000),
    seed: z.int().min(0).max(0xffff_ffff), vramBudgetMiB: z.int().min(1).max(2 ** 32),
    tileManifest: z.literal(pixelRegression.fitManifest),
    manifestSha256: digest, splitSha256: digest,
  }
}

function visionDriver<const Id extends 'yolo11' | 'pytorch_segmentation' | 'pytorch_change_detection'>(id: Id) {
  return z.strictObject({
    ...visionFields(id), precision: z.enum(['fp16', 'bf16', 'fp32']),
    batchSize, gradientAccumulation: accumulation, tileSize,
    exportFormat: z.enum(['onnx', 'safetensors', 'json']),
    assetSha256: z.record(asset, digest).refine((map) => {
      const count = Object.keys(map).length
      return count >= 2 && count <= 64
    }),
  })
}

const regression = z.strictObject({
  ...visionFields('pytorch_pixel_regression'),
  unit: pixelRegressionUnit,
  loss: z.enum(pixelRegression.losses).default(pixelRegression.defaults.loss),
  tileSize: tileSize.default(pixelRegression.defaults.tileSize),
  batchSize: batchSize.default(pixelRegression.defaults.batchSize),
  gradAccumSteps: accumulation.default(pixelRegression.defaults.gradAccumSteps),
  amp: z.literal(true).default(pixelRegression.defaults.amp),
  precision: z.enum(['fp16', 'bf16']).default(pixelRegression.defaults.precision),
  exportFormat: z.literal(pixelRegression.exportFormat).default(pixelRegression.exportFormat),
  assetSha256: z.record(z.enum(pixelRegression.fitPaths), digest),
})

const vision = z.discriminatedUnion('id', [
  visionDriver('yolo11'), visionDriver('pytorch_segmentation'), visionDriver('pytorch_change_detection'), regression,
])

const gpu = z.strictObject({
  status: z.literal('APPROVED_TRAINER_SOFT_BUDGET'),
  trainerSha256: digest,
  detection: detection.optional(),
  gpuDeviceUuid: uuid.optional(),
  driver: vision.optional(),
  allocatorFraction: z.number().positive().max(1),
  nvmlLimitBytes: z.int().positive(),
  nvmlPollMs: z.int().positive().max(100),
  cgroupRamBytes: ram,
  swapBytes: z.literal(0),
  mountTestVolume: z.literal(false),
  onOvershootOrOom: z.literal('KILL_TREE_IMMEDIATELY'),
  onMonitorLoss: z.literal('QUARANTINE_DEVICE'),
  releaseAfter: z.literal('NVML_CONTEXT_ZERO'),
}).refine(({ driver, detection, gpuDeviceUuid, nvmlLimitBytes, trainerSha256 }) => !driver ||
  (!detection && !gpuDeviceUuid && trainerSha256 === reviewedGpu.vision && driver.vramBudgetMiB * 2 ** 20 <= nvmlLimitBytes))

/** Explicit drivers take frozen inputs. Omitting the driver preserves the pinned image entry points. */
export const trainerConfig = z.union([cpu, gpu])

/** Host registration follows the run until publication or failure. */
export interface TrainingRegistration {
  metricsMiB: number
  stage(path: string): void
  publish(path: string): void
  cancel(): void
}

/** Host registration for approved trainers monitored by the Schedule plugin. */
export interface GisTrainingMonitor {
  /** Register a reviewed producer in its live Session.
   * @param session - Live Session.
   * @param kind - Device selected by the approved trainer.
   * @param model - Fixed driver name.
   * @returns Host-only lifecycle handle.
   */
  registerTraining(session: Session, kind: 'cpu' | 'gpu',
    model: keyof typeof driverRegistry | 'reviewed_cpu' | 'yolo_detect'): TrainingRegistration
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    gisTrainingMonitor: GisTrainingMonitor
  }
}

/** Whole MiB allocated solely to metrics.jsonl. */
export const metricsCapacity = z.int().min(1).max(64).default(4)

async function runCpu(config: z.infer<typeof cpu>, root: string, signal: AbortSignal, metricsMiB: number,
  registration?: TrainingRegistration) {
  const metricsBytes = metricsMiB * 2 ** 20
  const jsonBytes = 2 ** 20
  const { driver, trainerSha256, cgroupRamBytes } = config
  const files = ['metrics.jsonl', 'model.json', 'manifest.json', 'receipt.json']
  await withSandbox({
    root, image: 'gis-oci-cpu', worker: join(import.meta.dirname, '../python/linear_binary.py'),
    checks: { '/app/backend.py': trainerSha256 }, governance: { workload: 'geoai_train', cpuThreads: 1 },
    inputs: [{ name: 'train.json', path: 'train.json', sha256: driver.trainSha256, maxBytes: 8 * 2 ** 20,
      sameMount: true, exactBytes: true }],
    memoryBytes: cgroupRamBytes, inputBytes: 8 * 2 ** 20, outputBytes: metricsBytes + jsonBytes, stdoutBytes: 4096,
    destination: { path: 'published', directory: true, files },
  }, signal, async (job) => {
    // The Linux supervisor gives us a pinned /proc/<pid>/fd directory until commit.
    registration?.stage(await realpath(job.output))
    const { outputs } = await job.run({ epochs: driver.epochs })
    const metrics = outputs['metrics.jsonl']
    const model = outputs['model.json']
    if (!metrics || metrics.bytes > metricsBytes || !model || model.bytes > jsonBytes) throw new SandboxError('OUTPUT_QC_FAILED')
    await job.readback()
    const artifacts = Object.entries(outputs).map(([path, { sha256, bytes }]) => ({ path, sha256, sizeBytes: bytes }))
    const manifest = JSON.stringify({ driver, trainerSha256, files: artifacts }) + '\n'
    const sha256 = createHash('sha256').update(manifest).digest('hex')
    const receipt = JSON.stringify({
      receiptVersion: 'gis.receipt.v2', driver: driver.id, success: true,
      output: { path: 'manifest.json', sha256, sizeBytes: Buffer.byteLength(manifest) },
      verifiedFacts: [{ name: 'experimentFiles', value: artifacts.length, unit: 'files', definition: 'Hashed experiment files',
        sourceField: 'files.length', formulaVersion: '1', readbackHash: sha256 }],
      deliveryCard: `experimentFiles=${artifacts.length} files (Hashed experiment files)`,
    }) + '\n'
    if (model.bytes + Buffer.byteLength(manifest) + Buffer.byteLength(receipt) > jsonBytes) throw new SandboxError('BUDGET_EXCEEDED')
    await job.artifact('manifest.json', manifest)
    await job.artifact('receipt.json', receipt)
  })
}

/** The host checks the trainer digest against its own allowlist before admitting a job. */
export interface ApprovedTrainer {
  /**
   * @param config - Pinned training driver and its resource limits.
   * @param experimentId - Reviewed experiment with no test mount or user code.
   * @param signal - Job cancellation.
   * @returns Resolves after publication and settlement. Missing vision dependencies reject with
   * BACKEND_UNAVAILABLE and runtime evidence in the cause. Inspect retained leases before retrying.
   */
  run(config: z.infer<typeof trainerConfig>, experimentId: string, signal: AbortSignal): Promise<void>
}

type Watch = NonNullable<ScheduleService['batches']>['watchTraining']
type Source = Extract<Parameters<Watch>[1], { job: object }>
type MonitorSettings = Omit<Extract<Parameters<Watch>[0], { taskId: string }>, 'directory' | 'taskId' | 'vramStopMiB'>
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
  monitoring: MonitorSettings & { metricsMiB?: number }
  /** Web Hosts supply the live owner. Standalone offline jobs have no Session or Remote visibility. */
  owner?: { ctx: Context; session: Session }
  report: Source['report']
}): ApprovedTrainer {
  const { root, image, trainerSha256, timeoutMs, owner } = host
  const { metricsMiB: configured } = { ...host.monitoring }
  const capacity = metricsCapacity.parse(configured)
  function register(kind: 'cpu' | 'gpu', model: keyof typeof driverRegistry | 'yolo_detect') {
    if (!owner) return
    const monitor = owner.ctx.get('gisTrainingMonitor')
    if (!monitor) throw new SandboxError('WATCHDOG_LOST')
    const registration = monitor.registerTraining(owner.session, kind, model)
    if (configured !== undefined && registration.metricsMiB !== capacity) {
      registration.cancel()
      throw new SandboxError('CONFIG')
    }
    return registration
  }
  return {
    async run(input, experimentId, signal) {
      const parsed = trainerConfig.safeParse(input)
      if (!parsed.success || parsed.data.trainerSha256 !== trainerSha256) {
        throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
      }
      const taskId = z.uuidv4().parse(experimentId)
      const directory = join(root, taskId)
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 86400000) throw new SandboxError('CONFIG')
      if (parsed.data.status === 'APPROVED_CPU_TRAINER') {
        if (await realpath(directory) !== directory || ((await lstat(directory)).mode & 0o077)) {
          throw new SandboxError('PATH_DENIED')
        }
        const run = register('cpu', parsed.data.driver.id)
        try {
          await runCpu(parsed.data, directory, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), run?.metricsMiB ?? capacity, run)
          run?.publish(join(directory, 'published'))
        } catch (error) {
          run?.cancel()
          throw error
        }
        return
      }
      const { status, allocatorFraction, nvmlLimitBytes, nvmlPollMs, cgroupRamBytes, driver, detection, gpuDeviceUuid } = parsed.data
      const task = driver?.task
      const mode = driver ? 'vision' : detection ? 'yolo_detect' : 'linear_binary'
      if (image !== reviewedGpu.image || trainerSha256 !== reviewedGpu[mode]) {
        throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
      }
      const abort = new AbortController()
      const probe: ReturnType<Source['probe']> = { heartbeatAt: Date.now(), vramMiB: 0, oom: false }
      let watch: ReturnType<Watch> | undefined
      const run = register('gpu', driver?.id ?? (detection ? 'yolo_detect' : 'linear_binary'))
      const metricsMiB = run?.metricsMiB ?? capacity
      try {
        await superviseGpu({
          metricsMiB, directory, image, trainerSha256, timeoutMs, status, allocatorFraction, nvmlPollMs, cgroupRamBytes,
          ...(driver ? { mode: 'vision', driver, gpuDeviceUuid: driver.uuid, nvmlLimitBytes: driver.vramBudgetMiB * 2 ** 20 }
            : { ...(detection ? { mode: 'yolo_detect', detection } : { mode: 'train' }), gpuDeviceUuid, nvmlLimitBytes }),
        }, AbortSignal.any([signal, abort.signal]), (raw) => {
          const event = eventSchema.parse(raw)
          if (watch && !watch.active && !abort.signal.aborted) throw new SandboxError('WATCHDOG_LOST')
          probe.heartbeatAt = Date.now()
          if (event.event === 'lease') {
            if (watch) throw new SandboxError('WATCHDOG_LOST')
            if (dirname(event.directory) !== directory || !/^\.gpu-[\w-]+$/.test(basename(event.directory))) {
              throw new SandboxError('PATH_DENIED')
            }
            run?.stage(event.directory)
            const settings = { ...host.monitoring, metricsMiB, taskId, directory: event.directory,
              ...(task ? { task } : {}), vramStopMiB: Math.ceil(event.budget / 2 ** 20) }
            watch = host.batches.watchTraining(settings, {
              report: host.report, probe: () => probe,
              job: {
                running: () => probe.exitCode === undefined,
                stop: (reason) => {
                  if (probe.exitCode !== undefined) return { outcome: 'already-finished' }
                  abort.abort(reason)
                  return { outcome: 'requested' }
                },
              },
            })
          } else if (event.event === 'sample') {
            probe.vramMiB = event.used / 2 ** 20
          } else {
            probe.oom = event.failure === 'OOM'
            probe.exitCode = event.exitCode
            if (event.failure === 'NONFINITE' || event.failure === 'TIMEOUT' || event.failure === 'VRAM') probe.failure = event.failure
            else if (event.failure && !['OOM', 'CANCELLED'].includes(event.failure)) probe.failure = 'CRASH'
            if (event.failure === 'CANCELLED') watch?.close()
            else if (watch) {
              // The native process has already exited and reconciled.
              watch.check()
              watch.close()
            }
          }
        })
        if (!watch || probe.exitCode !== 0 || probe.failure || probe.oom || abort.signal.aborted) throw new SandboxError('WATCHDOG_LOST')
        run?.publish(join(directory, 'published'))
      } catch (error) {
        run?.cancel()
        if (watch?.active && error instanceof SandboxError && error.quarantine) {
          probe.failure = 'QUARANTINED'
          watch.check()
        }
        throw error
      } finally {
        watch?.close()
      }
    },
  }
}
