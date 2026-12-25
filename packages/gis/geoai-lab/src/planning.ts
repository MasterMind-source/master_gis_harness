/** Shared request validation and resource declaration for GeoAI planning tools. */
import { adviseHardware, hardwareGuidance, type GpuBackend, type HardwareCapability, type HardwareDevice,
  type HardwareProfile, type IsolationTier } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { pixelRegression } from './driver-registry.ts'
import { directUuidTrainerStatus } from './trainer.ts'

/** Planning runs as a single-threaded Host operation. */
export const resourceBudget = {
  workload: 'standard', cpuThreads: 1, execution: 'host', allowGpu: false, training: false,
} as const

/** Use the same frozen tile dimensions for CPU preparation and the regression driver. */
export const regressionTiling = { tileSize: pixelRegression.defaults.tileSize, tileOverlap: 32 } as const

/** The structured result and model text carry the same advisory plan. */
export const planOutput = {
  schema: { type: 'object', additionalProperties: false,
    properties: { plan: { type: 'object', required: true, additionalProperties: true } } },
  render: (_args: object, value: { plan: object }) =>
    [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

/**
 * Validate the full request before any probe or planning work.
 * @param schema - Closed request schema.
 * @param args - Model-supplied tool arguments.
 * @returns Validated arguments, or a tool argument error naming the invalid fields.
 */
export function parsePlanRequest<S extends z.ZodType>(schema: S, args: unknown): z.output<S> {
  const result = schema.safeParse(args)
  if (!result.success) {
    throw new ToolArgsError(result.error.issues.map(issue => `${issue.path.join('.') || 'request'}: ${issue.message}`))
  }
  return result.data
}

const gpuBackends = ['cuda', 'rocm', 'mps'] as const
const gpuTiers = ['hw_mig', 'exclusive_uuid', 'shared_soft'] as const
const isolation = z.enum([...gpuTiers, 'cpu_only', 'unavailable'])
const count = z.int().nonnegative()
const cores = z.int().min(1).max(65536)
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/).refine(value => !/\s/.test(value))
const device = z.strictObject({
  uuid: identifier, backend: z.enum(gpuBackends), name: z.string().min(1).max(160),
  totalVramMiB: count, freeVramMiB: count, migEnabled: z.boolean().optional(),
  computeCapability: z.string().max(12).regex(/^\d+\.\d+$/).optional(),
}).refine(row => row.freeVramMiB <= row.totalVramMiB, { message: 'Free VRAM must fit in total VRAM.' })
  .transform(({ computeCapability, migEnabled, ...row }): HardwareDevice => ({
    ...row, ...(computeCapability !== undefined && { computeCapability }), ...(migEnabled !== undefined && { migEnabled }),
  }))
const capability = z.strictObject({
  detected: z.boolean(), runnableInSandbox: z.boolean(), isolationTier: isolation, reason: z.string().max(512).optional(),
  devices: z.array(device).max(64),
  runnableDevices: z.array(z.strictObject({ uuid: identifier, isolationTier: z.enum(gpuTiers) })).max(64),
}).transform(({ reason, ...row }): HardwareCapability => ({ ...row, ...(reason !== undefined && { reason }) }))

/** Offline observations use the same fields as a live HardwareProfile. */
export const hardwareProfile = z.strictObject({
  cpu: z.strictObject({ logicalCores: cores, physicalCores: cores.optional(), availableCores: cores,
    arch: identifier, platform: identifier,
  }).transform(({ physicalCores, ...cpu }): HardwareProfile['cpu'] =>
    ({ ...cpu, ...(physicalCores !== undefined && { physicalCores }) })),
  ram: z.strictObject({ totalMiB: count, availableMiB: count }),
  sandbox: z.strictObject({ mode: z.enum(['L1_BWRAP', 'L1_OCI']), bwrap: z.boolean(), oci: z.boolean(),
    gpuPassthrough: z.boolean() }),
  backends: z.strictObject({ cuda: capability, rocm: capability, mps: capability, cpu: capability }),
  gpuLeases: z.strictObject({
    busyGpuUuids: z.array(identifier).max(64), quarantinedGpuUuids: z.array(identifier).max(64),
    exclusiveReadyGpuUuids: z.array(identifier).max(64),
  }).optional(),
}).transform(({ gpuLeases, ...profile }): HardwareProfile =>
  ({ ...profile, ...(gpuLeases !== undefined && { gpuLeases }) })).superRefine((profile, ctx) => {
  if (profile.ram.availableMiB > profile.ram.totalMiB ||
      profile.cpu.availableCores > profile.cpu.logicalCores ||
      (profile.cpu.physicalCores ?? 0) > profile.cpu.logicalCores) {
    ctx.addIssue({ code: 'custom', message: 'Available resources must fit in total resources.' })
  }
  const { cpu, ...gpus } = profile.backends
  if (cpu.devices.length || cpu.runnableDevices.length || (cpu.runnableInSandbox && !cpu.detected) ||
      cpu.isolationTier !== (cpu.runnableInSandbox ? 'cpu_only' : 'unavailable')) {
    ctx.addIssue({ code: 'custom', path: ['backends', 'cpu'], message: 'Provide a consistent CPU sandbox state.' })
  }
  const deviceIds = new Set<string>()
  for (const backend of gpuBackends) {
    const state = gpus[backend]
    const ids = new Set(state.devices.map(row => row.uuid))
    const strongest = gpuTiers.find(tier => state.runnableDevices.some(row => row.isolationTier === tier))
    if (state.runnableInSandbox !== Boolean(strongest) || state.isolationTier !== (strongest ?? 'unavailable') ||
        (!state.detected && (ids.size > 0 || state.runnableInSandbox)) ||
        (state.runnableInSandbox && !profile.sandbox.gpuPassthrough) ||
        ids.size !== state.devices.length || state.devices.some(row => row.backend !== backend || deviceIds.has(row.uuid)) ||
        new Set(state.runnableDevices.map(row => row.uuid)).size !== state.runnableDevices.length ||
        state.runnableDevices.some(row => !ids.has(row.uuid) || (row.isolationTier === 'hw_mig' && backend !== 'cuda'))) {
      ctx.addIssue({ code: 'custom', path: ['backends', backend], message: 'Provide consistent sandbox evidence for each GPU UUID.' })
    }
    for (const id of ids) deviceIds.add(id)
  }
})

/** Request fields common to both CPU template tools. */
export const scaffoldFields = {
  profile: hardwareProfile.optional(),
  inputPath: z.string().max(240).regex(/^assets\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.json$/)
    .refine(value => !/\s/.test(value)).optional(),
  seed: count.max(0xffff_ffff).optional(),
  blockSize: z.number().positive().optional(),
  buffer: z.number().nonnegative().optional(),
}

/** Tool descriptions for the CPU template inputs and optional offline profile. */
export const scaffoldParameters = {
  profile: { type: 'object', additionalProperties: true, description:
    'Optional offline HardwareProfile with cpu, ram, sandbox and cuda/rocm/mps/cpu backends. It carries no execution authorization.' },
  inputPath: { type: 'string', description: 'Relative assets/ path of the input JSON manifest.' },
  seed: { type: 'integer', description: 'Deterministic spatial split and estimator seed.' },
  blockSize: { type: 'number', description: 'Spatial block side length in metres.' },
  buffer: { type: 'number', description: 'Minimum gap in metres between retained samples in different blocks.' },
} as const

/**
 * Resolve the common scaffold settings and reject a buffer that consumes a full block.
 * @param args - Validated template inputs.
 * @param defaultPath - Relative JSON input path for this template.
 * @returns Deterministic spatial settings embedded as data in the CPU script.
 */
export function spatialSettings(args: {
  inputPath?: string | undefined
  seed?: number | undefined
  blockSize?: number | undefined
  buffer?: number | undefined
}, defaultPath: string) {
  const { inputPath = defaultPath, seed = 42, blockSize = 1000, buffer = blockSize / 10 } = args
  if (buffer >= blockSize) throw new ToolArgsError(['buffer: Use a buffer smaller than the spatial block.'])
  return { inputPath, seed, blockSize, buffer }
}

function threads(cores: number, memoryMiB: number) {
  const cap = Math.min(4, cores, Math.max(1, Math.floor(memoryMiB / 512)))
  return { OMP_NUM_THREADS: cap, OPENBLAS_NUM_THREADS: cap, GDAL_NUM_THREADS: cap }
}

/**
 * Select conservative experiment starting points from sandbox-verified hardware observations.
 * @param profile - Live observations or a validated offline profile.
 * @param workload - CPU work or an advisory reviewed GPU workload.
 * @param minVramMiB - Optional minimum free device memory before reserve.
 * @returns Placement, CPU and GPU settings, and independent advisory statuses for the generic OCI probe and approved trainer.
 */
export function planHardware(profile: HardwareProfile, workload: 'cpu' | 'reviewed-gpu', minVramMiB = 0) {
  const { backends } = hardwareGuidance(profile)
  const cpuAdvice = adviseHardware(profile, { workload: 'cpu' })
  const cores = cpuAdvice.threadBudgets.OMP_NUM_THREADS
  const limits = threads(cores, cpuAdvice.memoryCapMiB)
  const cpu = {
    backend: 'cpu', isolationTier: cpuAdvice.isolationTier, runnableInSandbox: cpuAdvice.recommendedBackend === 'cpu',
    precision: 'fp32', batchSize: 1, inferenceBatchSize: 1, gradientAccumulation: 1, dataloaderWorkers: 0,
    tileSize: cpuAdvice.memoryCapMiB >= 2048 ? 512 : 256, tileOverlap: cpuAdvice.memoryCapMiB >= 2048 ? 64 : 32,
    threadBudgets: limits, memoryCapMiB: cpuAdvice.memoryCapMiB, vramBudgetMiB: 0, vramMarginMiB: 0,
  } as const

  const occupied = new Set([...(profile.gpuLeases?.busyGpuUuids ?? []), ...(profile.gpuLeases?.quarantinedGpuUuids ?? [])])
  const available = (backend: GpuBackend) => {
    const state = profile.backends[backend]
    return state.detected && state.runnableInSandbox ? state.runnableDevices.filter(row => !occupied.has(row.uuid)) : []
  }
  const arbitraryGpuScripts = gpuBackends.map(backend => ({
    backend, status: available(backend).some(row => row.isolationTier === 'hw_mig')
      ? 'REQUIRES_VERIFIED_MIG_AND_APPROVAL' : 'DISALLOWED',
  }))
  const mpsDevices = profile.backends.mps.devices.map(device => ({
    ...device, freeVramMiB: Math.min(device.freeVramMiB, profile.ram.availableMiB),
  }))
  const candidates = {
    cuda: { ...profile.backends.cuda, runnableDevices: available('cuda') },
    rocm: { ...profile.backends.rocm, runnableDevices: available('rocm') },
    mps: { ...profile.backends.mps, devices: mpsDevices, runnableDevices: available('mps') },
    cpu: profile.backends.cpu,
  }
  // Filter out devices whose remaining VRAM would not fit the smallest template even after reserving headroom.
  for (const backend of gpuBackends) {
    candidates[backend].runnableDevices = candidates[backend].runnableDevices.filter((row) => {
      const device = candidates[backend].devices.find(device => device.uuid === row.uuid)
      if (!device) return false
      const free = device.freeVramMiB
      return free - vramMargin(backend, row.isolationTier, free) >= 1024
    })
  }
  const recommendation = adviseHardware({ ...profile, backends: candidates }, { workload, minVramMiB })
  const { recommendedBackend, gpuDeviceUuid, isolationTier } = recommendation
  const selected = recommendedBackend && recommendedBackend !== 'cpu' && gpuDeviceUuid
    ? candidates[recommendedBackend].devices.find(row => row.uuid === gpuDeviceUuid) : undefined
  const gpu = selected ? gpuSettings(cpu, selected, isolationTier, cores) : null
  const placement = { ...recommendation, threadBudgets: gpu?.threadBudgets ?? cpu.threadBudgets }
  const genericOciGpuProbe = profile.sandbox.mode !== 'L1_OCI' ? 'not_selected'
    : profile.sandbox.gpuPassthrough ? 'verified' : 'unverified'
  return { backends, placement, cpu, gpu, executionAuthorized: false as const, policy: {
    genericOciGpuProbe,
    approvedDirectUuidTrainer: directUuidTrainerStatus(profile.backends.cuda.devices, occupied),
    arbitraryGpuScripts,
    selectedArbitraryGpuScript: isolationTier === 'hw_mig' ? 'REQUIRES_VERIFIED_MIG_AND_APPROVAL' : 'DISALLOWED',
    gpuExecution: 'AUDITED_PARAMETERIZED_DRIVER_REQUIRED',
    cpuExecution: 'SANDBOX_PER_CALL_APPROVAL_REQUIRED',
  } }
}

function vramMargin(backend: GpuBackend, tier: IsolationTier, freeMiB: number) {
  const fraction = backend === 'mps' ? 0.4 : tier === 'hw_mig' ? 0.15 : 0.25
  return Math.max(512, Math.ceil(freeMiB * fraction))
}

function gpuSettings(cpu: { threadBudgets: ReturnType<typeof threads>; memoryCapMiB: number },
  device: HardwareDevice, isolationTier: IsolationTier, cores: number) {
  const { backend, uuid, totalVramMiB, freeVramMiB, computeCapability } = device
  const vramMarginMiB = vramMargin(backend, isolationTier, freeVramMiB)
  const vramBudgetMiB = freeVramMiB - vramMarginMiB
  // ROCm and MPS profiles lack a portable precision capability probe.
  const cudaMajor = backend === 'cuda' ? Number(computeCapability?.split('.')[0]) : 0
  const precision = cudaMajor >= 8 && totalVramMiB > 6 * 1024 && vramBudgetMiB >= 4096
    ? 'bf16' : cudaMajor >= 7 ? 'fp16' : 'fp32'
  const workspaceMiB = precision === 'fp32' ? Math.floor(vramBudgetMiB / 2) : vramBudgetMiB
  const tier = totalVramMiB >= 20 * 1024 && workspaceMiB >= 14000 ? '24gb-plus'
    : totalVramMiB >= 11 * 1024 && workspaceMiB >= 7500 ? '12-to-16gb'
      : totalVramMiB > 6 * 1024 && workspaceMiB >= 4096 ? '8gb' : 'low-vram'
  const presets = {
    'low-vram': { batchSize: 1, gradientAccumulation: 8, tileSize: workspaceMiB >= 2500 ? 512 : 256, tileOverlap: workspaceMiB >= 2500 ? 64 : 32 },
    '8gb': { batchSize: 2, gradientAccumulation: 4, tileSize: 512, tileOverlap: 64 },
    '12-to-16gb': { batchSize: 4, gradientAccumulation: 2, tileSize: 768, tileOverlap: 96 },
    '24gb-plus': { batchSize: 8, gradientAccumulation: 1, tileSize: 1024, tileOverlap: 128 },
  }
  const settings = presets[tier]
  const dataloaderWorkers = Math.min(4, Math.max(0, cores - 1), Math.floor(cpu.memoryCapMiB / 1024))
  return { backend, uuid, isolationTier, tier, precision, ...settings, inferenceBatchSize: settings.batchSize,
    dataloaderWorkers, threadBudgets: threads(cores - dataloaderWorkers, cpu.memoryCapMiB),
    memoryCapMiB: cpu.memoryCapMiB, totalVramMiB, freeVramMiB, vramMarginMiB, vramBudgetMiB }
}

/**
 * Render a CPU script that applies the inherited thread ceiling before loading spatial libraries.
 * @param task - Pinned kit module for the generated operation.
 * @param config - JSON parameters for that module.
 * @param limits - Planned upper bounds for native threads.
 * @returns Source for the per-call reviewed CPU runner.
 */
export function cpuScript(task: 'vision' | 'tabular', config: object, limits: ReturnType<typeof threads>): string {
  return `import json
from gis_geoai_kit.scaffold import cap_threads

cap_threads(${JSON.stringify(limits)})
from gis_geoai_kit.${task} import run

if __name__ == "__main__":
    run(json.loads(${JSON.stringify(JSON.stringify(config))}))
`
}
