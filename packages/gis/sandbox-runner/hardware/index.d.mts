/** Host inventory, sandbox verification and workload placement. */
import type { Stats } from 'node:fs'

/** Windows private access failed or the caller supplied only Node metadata. */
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

/** Local drive path. File operations require a private parent. Byte transfers are limited to 16 MiB. */
export type WindowsPrivateRequest = { path: string } & (
  | { op: 'verify' | 'ensure'; kind: 'file' | 'directory' }
  | { op: 'mkdir' }
  | { op: 'read'; maxBytes: number }
  | { op: 'write'; data: Uint8Array; replace?: boolean }
  | { op: 'sqlite'; create?: boolean }
)

/**
 * Verify or create one entry under an existing directory. Ensure preserves existing entries.
 * Mkdir and atomic writes are exclusive unless write replacement is explicitly requested.
 * SQLite checks the database and existing WAL, SHM and journal together. Only the database
 * can be created. Verification is a snapshot and grants no authority to reopen a path.
 * @param trustedPython - Absolute Windows executable already authenticated by the launcher.
 * @param request - Operation performed entirely on pinned handles in the helper.
 * @returns Token user SID, database presence (otherwise true), and bytes for reads (otherwise empty).
 * @throws WindowsPrivatePermissionError on refusal or unknown outcome. Inspect state before retrying writes.
 */
export function windowsPrivateStorage(trustedPython: string, request: WindowsPrivateRequest): {
  sid: string
  present: boolean
  data: Buffer
}

/** Retain verified NTFS handles through the consumer's close.
 * @param python - Authenticated host interpreter.
 * @param request - Name, principal and access mode.
 * @returns Synchronous check and release. Before switching to WAL, check('wal') pins a private
 * rollback journal with delete sharing. The next check pins any surviving name without delete sharing.
 */
export function pinPrivatePath(python: string, request: {
  path: string; sid: string; kind: 'sqlite' | 'config' | 'release'
}): { check(mode?: 'wal'): void; release(): void }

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

/** Resolve the private per-user path across workspaces and profiles.
 * @param python - Trusted Windows interpreter, defaulting to GIS_HOST_PYTHON.
 * @returns Absolute ledger path.
 */
export function resourceBrokerPath(python?: string): string

/** @returns The configured broker path without creating its parent directory. */
export function resourceBrokerReadPath(): string

type ResourceFile = { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string }

/** Decimal POSIX identifiers and timestamps preserve nanoseconds across JSON round trips. */
export type ResourceDatabaseIdentity = { db: ResourceFile; wal: ResourceFile | null }

/** Reject linked database files and sidecars.
 * @param path - Absolute POSIX database path.
 * @returns Current files, or undefined when the main file is absent.
 */
export function resourceDatabaseIdentity(path: string): ResourceDatabaseIdentity | undefined

type ResourceConnection = {
  db: import('node:sqlite').DatabaseSync
  identity: ResourceDatabaseIdentity | undefined
  check(mode?: 'wal'): void
  close(): void
}

/** Open a broker database with live Windows ACL checks. Readers reject pending rollback journals and open a private copy.
 * Call check() after reading to reject concurrent file changes and close() to release storage.
 * @param path - Absolute database path.
 * @param readOnly - A reader may observe an absent database.
 * @param python - Launcher-authenticated interpreter, defaulting to GIS_HOST_PYTHON.
 * @returns Owned connection or undefined for a missing read-only database.
 */
export function openResourceDatabase(path: string, readOnly: false): ResourceConnection
export function openResourceDatabase(path: string, readOnly: true, python?: string): ResourceConnection | undefined

type ResourceSample = () => Pick<HardwareProfile, 'cpu' | 'ram'>

/** @param host - Live host inventory.
 * @returns Thread and RAM capacity before charging outstanding leases. A quarter of physical RAM stays outside the broker.
 */
export function resourceCapacity(host: ReturnType<ResourceSample>): { cpuThreads: number; ramMiB: number }

/** Public lease diagnostics omit identifiers other than the ledger generation and exclude recovery evidence. */
export type ResourceLeaseSummary = {
  leaseGeneration: number
  state: 'reserved' | 'running' | 'quarantined'
  health: 'current' | 'stale' | 'orphaned' | 'quarantined'
  cpuThreads: number
  ramMiB: number
}

/** @param row - Outstanding reservation and owner observations.
 * @param cutoff - Heartbeat cutoff in epoch milliseconds.
 * @returns Diagnostic health only. No state authorizes release.
 */
export function resourceLeaseHealth(row: {
  state: ResourceLeaseSummary['state']; heartbeatAt: number; ownerPid: number; gpuBackend: string | null
}, cutoff: number): ResourceLeaseSummary['health']

type MeasuredBroker = {
  status: 'ready' | 'busy' | 'quarantine_blocked'
  active: number
  quarantined: number
  availableRamMiB: number
  lockedRamMiB: number
}

/** Active includes quarantine. Missing storage has zero reservations. Failed reads leave all counts unknown. */
export type HardwareBroker = MeasuredBroker
  | { status: 'uninitialized'; active: 0; quarantined: 0; availableRamMiB: null; lockedRamMiB: 0 }
  | { status: 'read_error'; active: null; quarantined: null; availableRamMiB: null; lockedRamMiB: null }

/** Ready means positive RAM remains. At zero RAM, quarantine_blocked indicates at least one quarantined lease.
 * Busy covers other RAM exhaustion. Neither state predicts admission for a particular CPU or exclusive request.
 */
export type ResourceBrokerSummary =
  | (MeasuredBroker & { totalRamMiB: number; totalCpuThreads: number; availableCpuThreads: number; leases: ResourceLeaseSummary[] })
  | (Exclude<HardwareBroker, MeasuredBroker> & { totalRamMiB: null; totalCpuThreads: null; availableCpuThreads: null; leases: [] })

/** Inspect a checked private snapshot without initializing, migrating or releasing any broker resources.
 * @param path - Absolute ledger path, defaulting to the configured shared ledger.
 * @param sample - Live host capacity sampler, defaulting to probeHostResources.
 * @param python - Trusted Windows interpreter, defaulting to GIS_HOST_PYTHON.
 * @returns Path-free capacity and outstanding leases in generation order. Missing storage is uninitialized.
 * Unsafe, changing or unreadable storage yields read_error without partial results.
 */
export function readResourceBrokerSummary(path?: string, sample?: ResourceSample, python?: string): ResourceBrokerSummary

/** @param sample - Host inventory sampler, defaulting to probeHostResources.
 * @param python - Trusted Windows interpreter, defaulting to GIS_HOST_PYTHON.
 * @returns Compact broker totals and GPU occupancy from one snapshot. GPU occupancy is absent on missing or failed reads.
 */
export function readHardwareLeases(sample?: ResourceSample, python?: string): { broker: HardwareBroker; gpuLeases?: GpuLeaseStatus }

/** Read broker occupancy under the same private storage checks as the writer.
 * @param python - Trusted Windows interpreter, defaulting to GIS_HOST_PYTHON.
 * @returns Current occupancy, or undefined without an initialized broker.
 */
export function readGpuLeases(python?: string): GpuLeaseStatus | undefined

/** Point-in-time host observations and verified readiness for the selected sandbox mode. */
export type HardwareProfile = {
  /** Live probes include broker occupancy. Offline inventories may omit it. */
  broker?: HardwareBroker
  gpuLeases?: GpuLeaseStatus
  cpu: { logicalCores: number; physicalCores?: number; availableCores: number; arch: string; platform: string }
  ram: { totalMiB: number; availableMiB: number }
  sandbox: { mode: SandboxMode; bwrap: boolean; oci: boolean; gpuPassthrough: boolean }
  backends: Record<HardwareBackend, HardwareCapability>
}

/** Host observations included in the hardware receipt facts. */
export interface HardwareFactSource {
  broker?: HardwareBroker | undefined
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
  hostPython?: string
  /** Private host-validated CLI and connection arguments. Null disables OCI probing. */
  ociCommand?: readonly string[] | null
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
  broker?: HardwareBroker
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
