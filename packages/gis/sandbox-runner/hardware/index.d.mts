/** Host inventory, sandbox verification and workload placement. */
import type { Stats } from 'node:fs'

/** Windows cannot establish private ownership and ACLs with Node filesystem metadata. */
export class WindowsPrivatePermissionError extends Error {
  /** Stable refusal for an operation requiring private filesystem access. */
  readonly code: 'WINDOWS_PRIVATE_PERMISSION_UNVERIFIED'
  constructor()
}

type PrivateEntry = {
  stat: Stats
  kind: 'directory' | 'file'
  mode: number
  mask?: number
  owner?: 'current' | number
  invalid: () => Error
}

/** Require private permissions using the caller's lstat or open-handle stat.
 * @param entry - Kind, mode, optional UID, and refusal. Omit for a platform check before I/O.
 * @param platform - Filesystem platform. Defaults to the Host platform.
 * @throws WindowsPrivatePermissionError on Windows, or the supplied refusal for invalid POSIX metadata.
 */
export function assertPrivatePermissions(entry?: PrivateEntry, platform?: NodeJS.Platform): void

export type GpuBackend = 'cuda' | 'rocm' | 'mps'
export type HardwareBackend = GpuBackend | 'cpu'
export type IsolationTier = 'hw_mig' | 'exclusive_uuid' | 'shared_soft' | 'cpu_only' | 'unavailable'
export type SandboxMode = 'L1_BWRAP' | 'L1_OCI'
export type OciEngine = 'docker' | 'podman'

/** Inventory by device identity. Zero MiB represents a measurement unavailable from the driver. */
export type HardwareDevice = {
  uuid: string
  name: string
  backend: GpuBackend
  totalVramMiB: number
  freeVramMiB: number
  migEnabled?: boolean
  computeCapability?: string
}

/** A successful probe proves only the listed UUIDs and strongest measured isolation tier. */
export type HardwareCapability = {
  detected: boolean
  runnableInSandbox: boolean
  isolationTier: IsolationTier
  reason?: string
  devices: HardwareDevice[]
  runnableDevices: { uuid: string; isolationTier: 'hw_mig' | 'exclusive_uuid' | 'shared_soft' }[]
}

/** Broker occupancy and sandbox-verified physical devices eligible for exclusive reservation. */
export type GpuLeaseStatus = {
  busyGpuUuids: string[]
  quarantinedGpuUuids: string[]
  exclusiveReadyGpuUuids: string[]
}

/**
 * @param leases - Currently charged broker leases.
 * @param devices - Verified CUDA placements, if measured.
 * @returns Device status without owner identifiers or billing details.
 */
export function gpuLeaseStatus(leases: readonly { gpuDeviceUuid: string | null; state: string }[],
  devices?: HardwareCapability['runnableDevices']): GpuLeaseStatus

/** @returns Absolute ledger path. The default is private to one user across workspaces and profiles. */
export function resourceBrokerPath(): string

/** @returns Current configured broker occupancy, or undefined without an initialized broker. */
export function readGpuLeases(): GpuLeaseStatus | undefined

/** Point-in-time host observations and verified readiness for the selected sandbox mode. */
export type HardwareProfile = {
  gpuLeases?: GpuLeaseStatus
  cpu: { logicalCores: number; physicalCores?: number; availableCores: number; arch: string; platform: string }
  ram: { totalMiB: number; availableMiB: number }
  sandbox: { mode: SandboxMode; bwrap: boolean; oci: boolean; gpuPassthrough: boolean }
  backends: Record<HardwareBackend, HardwareCapability>
}

/** Host observations included in the hardware receipt facts. */
export interface HardwareFactSource {
  cpu: Pick<HardwareProfile['cpu'], 'logicalCores'>
  ram: Pick<HardwareProfile['ram'], 'availableMiB'>
  sandbox: Pick<HardwareProfile['sandbox'], 'bwrap' | 'oci' | 'gpuPassthrough'>
  backends: Record<HardwareBackend, Pick<HardwareCapability, 'detected' | 'runnableInSandbox'>>
}

/**
 * @param profile - Measured fact fields.
 * @param readbackHash - SHA-256 of the serialized full profile.
 * @returns Ordered hardware receipt facts.
 */
export function hardwareFacts(profile: HardwareFactSource, readbackHash: string): {
  name: string; value: number | boolean; unit: string; definition: string
  formulaVersion: string; sourceField: string; readbackHash: string
}[]

/**
 * @param availableMiB - Host MemAvailable rounded down to MiB.
 * @param read - Kernel file reader returning undefined for missing files. Defaults to local procfs and cgroup mounts.
 * @returns Minimum host and visible ancestor headroom, or null when the hierarchy cannot be verified.
 */
export function linuxMemoryHeadroomMiB(availableMiB: number, read?: (path: string) => string | undefined): number | null

/**
 * @param exclusive - Include Linux cgroup headroom for exclusive admission. Ordinary inventory skips the walk.
 * @returns Live CPU and RAM measurements. Null headroom blocks exclusive grants.
 */
export function probeHostResources(exclusive?: boolean): Pick<HardwareProfile, 'cpu' | 'ram'> & {
  executionAvailableMiB?: number | null
}

/** Explicit probe selection. Omitted fields use the current worker deployment. */
export interface HardwareProbeOptions {
  gpuLeases?: GpuLeaseStatus
  mode?: SandboxMode
  engine?: OciEngine
}

/** Synchronous host operations, replaceable by Doctor and deterministic tests. */
export interface HardwareProbeHost {
  os: NodeJS.Platform
  arch: NodeJS.Architecture
  run(command: string, ...args: string[]): string | null
  resources?(): Pick<HardwareProfile, 'cpu' | 'ram'>
}

/**
 * Sample the host, run a fixed CPU smoke test and check installed CUDA passthrough by UUID.
 * @param options - Sandbox deployment to check.
 * @param host - Host operations. The default samples the current machine.
 * @returns Verified readiness and diagnostics for all four backends.
 */
export function probeHardwareProfile(options?: HardwareProbeOptions, host?: HardwareProbeHost): HardwareProfile

/**
 * Sample the current sandbox on a worker thread.
 * @param signal - Abort prevents delivery and allows owned probe cleanup to settle first.
 * @returns Observations from the completed probe.
 */
export function probeHardwareProfileAsync(signal: AbortSignal): Promise<HardwareProfile>

/** Workload placement requirements. */
export interface HardwareWorkload {
  workload?: 'cpu' | 'reviewed-gpu' | 'arbitrary-gpu'
  minVramMiB?: number
}

/** Suggested limits and one compatible placement, if available. */
export type HardwareAdvice = {
  gpuLeases?: GpuLeaseStatus
  recommendedBackend: HardwareBackend | null
  isolationTier: IsolationTier
  gpuEligible: boolean
  gpuDeviceUuid?: string
  fallbackReason?: string
  threadBudgets: { OMP_NUM_THREADS: number; OPENBLAS_NUM_THREADS: number; GDAL_NUM_THREADS: number }
  memoryCapMiB: number
}

/**
 * Evaluate placement against verified UUIDs and available resources.
 * @param profile - Completed point-in-time observations.
 * @param request - Workload class and optional GPU memory requirement. Defaults to CPU.
 * @returns Scheduling guidance without a reservation or an execution grant.
 */
export function adviseHardware(profile: HardwareProfile, request?: HardwareWorkload): HardwareAdvice

/** Compact model context with fixed backend count and a single recommended device. */
export interface HardwareGuidance {
  backends: Record<HardwareBackend, Pick<HardwareCapability, 'detected' | 'runnableInSandbox' | 'isolationTier' | 'reason'>>
  logicalCores: number
  availableRamMiB: number
  reviewedWorkload: HardwareAdvice
}

/**
 * Reduce the profile to planning facts that fit agent context.
 * @param profile - Completed host and sandbox observations.
 * @returns Bounded hardware guidance without device inventories.
 */
export function hardwareGuidance(profile: HardwareProfile): HardwareGuidance

/** Shared advisory service exposed through Cordis. */
export interface HardwareAdvisor {
  /**
   * @param signal - Caller cancellation.
   * @returns Fresh host and sandbox measurements.
   */
  probe(signal: AbortSignal): Promise<HardwareProfile>
  /**
   * @param signal - Caller cancellation.
   * @returns Compact planning facts suitable for one model context payload.
   */
  guidance(signal: AbortSignal): Promise<HardwareGuidance>
}
