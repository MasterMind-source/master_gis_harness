/** Admission and fenced lease transitions shared by callers of one SQLite file, per user by default. */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  adviseHardware, gpuLeaseStatus, openResourceDatabase, probeHostResources, resourceBrokerReadPath,
  resourceDatabaseIdentity, type GpuBackend, type HardwareProfile, type ResourceDatabaseIdentity,
} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { probeGpuDeviceTelemetry, type GpuDeviceTelemetryProbe } from './gpu-telemetry.ts'

export { probeGpuDeviceTelemetry, type GpuDeviceTelemetry, type GpuDeviceTelemetryProbe } from './gpu-telemetry.ts'

const vramToleranceMiB = 16
const GiB = 2 ** 30

/** Grants above this size require an empty ledger until settlement. */
export const SHARED_RAM_LIMIT_MIB = 4096
/** Free memory retained for the supervisor and concurrent host activity during exclusive jobs. */
export const EXCLUSIVE_RAM_RESERVE_MIB = 1024
/** Exact physical grant for the opt-in scientific OCI tier. */
export const SCIENTIFIC_RAM_MIB = 6144

/** General-purpose tiers available to all adapters. */
export type MemoryTierGiB = 1 | 2 | 4
/** Only the scientific OCI worker may select this tier. */
export type ScientificMemoryTierGiB = 6

/** Trusted worker selection after resolving the deployment mode. */
export interface SandboxExecution {
  image: string | undefined
  mode: string
}

/**
 * Check worker eligibility for the exclusive 6 GiB memory tier.
 * @param execution - Resolved worker selection. Omission denies the scientific tier.
 * @returns Whether the scientific image runs under OCI isolation.
 */
export function allowsScientificMemory(execution?: SandboxExecution): boolean {
  return execution?.image === 'sci' && execution.mode === 'L1_OCI'
}

/** Adapter limits before workflow admission. */
export interface SandboxBudget {
  /** Selects a physical RAM grant with extra virtual mapping space on native workers. */
  memoryTierGiB?: MemoryTierGiB | ScientificMemoryTierGiB
  /** Byte ceiling. General tiers allow reductions. The scientific tier requires the full grant. */
  memoryBytes?: number
  /** Aggregate private scratch quota in bytes, separate from final output bytes. */
  stagingBytes?: number
}

/**
 * Resolve RAM, native virtual address space and private disk space before admission.
 * @param request - Adapter limits. Untiered requests retain the exact native byte ceiling.
 * @param capBytes - Optional workflow RAM ceiling in bytes.
 * @param execution - Trusted deployment selection, required for the 6 GiB tier.
 * @returns Physical grant for the broker and OCI, native address limit and scratch quota.
 * @throws RangeError for invalid limits, unauthorized tiers or a clipped scientific grant.
 */
export function resolveSandboxBudget(request: SandboxBudget, capBytes = Number.MAX_SAFE_INTEGER, execution?: SandboxExecution): {
  memoryBytes: number
  nativeAddressSpaceBytes: number
  stagingBytes: number
} {
  const tier = request.memoryTierGiB
  if (tier === 6) {
    if (!allowsScientificMemory(execution)) throw new RangeError('6 GiB requires the sci image and L1_OCI.')
    const bytes = SCIENTIFIC_RAM_MIB * 2 ** 20
    if ((request.memoryBytes !== undefined && request.memoryBytes !== bytes) || capBytes < bytes) {
      throw new RangeError('The scientific tier requires a full 6144 MiB grant.')
    }
  } else if (tier !== undefined && ![1, 2, 4].includes(tier)) {
    throw new RangeError('Unsupported GIS memory tier.')
  } else if (request.memoryBytes !== undefined && Math.ceil(request.memoryBytes / 2 ** 20) >= SCIENTIFIC_RAM_MIB) {
    throw new RangeError('Select the explicit scientific tier for a 6 GiB grant.')
  }
  const memoryBytes = Math.min(positive(request.memoryBytes ?? (tier ?? 2) * GiB),
    positive(capBytes), tier === undefined ? Number.MAX_SAFE_INTEGER : tier * GiB)
  // GDAL, OpenBLAS and Python map libraries and thread arenas outside the working set.
  const nativeAddressSpaceBytes = tier === undefined ? memoryBytes : memoryBytes + GiB
  const stagingBytes = positive(request.stagingBytes ?? Math.min(memoryBytes * 2, 8 * GiB))
  return { memoryBytes, nativeAddressSpaceBytes, stagingBytes }
}

/** Default shares of the measured host. Standard jobs keep a single thread. */
const shares = {
  geoai_train: 2, geoai_eval: 4, raster_heavy: 2, vector_heavy: 4,
  pointcloud_3d: 2, photogrammetry: 1, qgis_render: 4, standard: 8,
}

/** Adapter classification used for sizing, independent of execution permissions. */
export type WorkloadClass = keyof typeof shares

/** Optional sizing requests. GPU placement requires a full profile with verified devices. */
export interface ResourceHints {
  cpuThreads?: number
  ramMiB?: number
  gdalCacheMiB?: number
  gpu?: 'reviewed-gpu' | 'arbitrary-gpu'
  minVramMiB?: number
}

type Capacity = { cpuThreads: number; ramMiB: number }
type Host = ReturnType<typeof probeHostResources> | HardwareProfile

/** A placement estimate grants no device access. */
export interface ResourceEstimate extends Capacity {
  workload: WorkloadClass
  gdalCacheMiB: number
  gpu?: {
    backend: GpuBackend
    deviceUuid: string
    baselineVramMiB?: number
    reservedVramMiB: number
  }
}

/** A failed admission leaves no lease behind. */
export interface ResourceBusy {
  ok: false
  code: 'RESOURCE_BUSY'
  activeLeases: Record<ActiveLease['state'], number>
  requested: Capacity
  available: Capacity
  /** Exclusive admission failures. Omitted for ordinary CPU or RAM exhaustion. */
  reason?: 'RAM_EXCLUSIVE' | 'RAM_HEADROOM' | 'RAM_UNVERIFIED'
}

/** Device-specific denials take precedence over a simultaneous host capacity shortfall. */
export type ResourceDenial = ResourceBusy | {
  ok: false
  code: 'GPU_BUSY' | 'GPU_QUARANTINED'
  gpuDeviceUuid: string
  lease: ActiveLease
} | {
  ok: false
  code: 'GPU_TELEMETRY_FAILED' | 'GPU_IN_USE'
  gpuDeviceUuid: string
  reason: string
}

type LeaseKey = { leaseId: ReturnType<typeof randomUUID>; leaseGeneration: number }
type Observation = Record<string, number>

const runtimeSchema = z.strictObject({ mode: z.enum(['host', 'L1_BWRAP', 'L1_OCI']), cgroup: z.boolean() })

/** Actual job isolation, independent of the current deployment settings. */
export type LeaseRuntime = z.infer<typeof runtimeSchema>

const runtimeTarget = z.string().min(1).max(2048).regex(/\S/u)
const ociEngineSchema = z.enum(['podman', 'docker'])
const recoveryTargets = z.object({
  ociContainerId: runtimeTarget.optional(),
  ociEngine: ociEngineSchema.optional(),
  dockerSocket: runtimeTarget.optional(),
  cgroupPath: runtimeTarget.optional(),
})
type RuntimeTargets = z.infer<typeof recoveryTargets>

/**
 * Resolve a Docker Unix socket pathname without preserving symlink aliases.
 * @param path - Absolute local socket pathname supplied by the launcher or operator.
 * @returns The canonical pathname, or undefined if it cannot be resolved.
 */
export function canonicalDockerSocket(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined
  try {
    const canonical = realpathSync.native(path)
    return statSync(canonical).isSocket() ? canonical : undefined
  } catch (error) {
    if (error instanceof Error && 'code' in error) return undefined
    throw error
  }
}

const startSchema = z.strictObject({ bootId: z.uuid(), startTimeTicks: z.string().regex(/^\d+$/u) })

function processStart(pid: number) {
  if (process.platform !== 'linux') return null
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  // The parenthesized comm can itself contain spaces and closing parentheses. Field 3 follows it.
  const startTimeTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  return startSchema.parse({ bootId, startTimeTicks })
}

/** Live leases include all reservations that still count against host capacity. */
export interface ActiveLease extends LeaseKey, Capacity {
  state: 'reserved' | 'running' | 'quarantined'
  workload: WorkloadClass
  ownerPid: number
  /** Null for legacy leases and platforms without Linux procfs. */
  ownerStart: z.infer<typeof startSchema> | null
  runtime: LeaseRuntime | null
  /** Container recorded at launch or verified during operator quarantine. */
  ociContainerId: string | null
  /** OCI engine recorded at launch or verified during operator quarantine. */
  ociEngine: z.infer<typeof ociEngineSchema> | null
  /** Canonical Docker Unix socket pathname, null until known or when using Podman. */
  dockerSocket: string | null
  /** Cgroup recorded at launch or verified during operator quarantine. */
  cgroupPath: string | null
  runId: string | null
  heartbeatAt: number
  observed: Observation
  gdalCacheMiB: number
  gpuDeviceUuid: string | null
  gpuBackend: GpuBackend | null
  gpuBaselineVramMiB: number | null
  gpuReservedVramMiB: number | null
  quarantineReason: string | null
  quarantineDetails: object | null
  reconcileState: 'pending' | null
  reconcileEvidence: object | null
  health: 'current' | 'stale' | 'orphaned' | 'quarantined'
}

/** The operation did not match a live lease or lacked verified release evidence. */
export class LeaseError extends Error {
  /** @param code - Stable refusal reason. */
  constructor(readonly code: 'STALE_LEASE' | 'RECONCILIATION_REQUIRED' | 'BROKER_IN_USE' | 'BROKER_FILES_CHANGED') {
    super(code === 'BROKER_IN_USE' ? code + ' — Stop all instances sharing the ledger and prevent restart before recovery.'
      : code === 'BROKER_FILES_CHANGED' ? code + ' — Inspect the Linux broker database and WAL again before recovery.'
        : code + ' — Inspect the current resource lease and verify cleanup before release.')
  }
}

function capacity({ cpu, ram }: Host): Capacity {
  return {
    cpuThreads: Math.min(cpu.availableCores, cpu.logicalCores, cpu.physicalCores ?? cpu.logicalCores),
    // Leave a quarter of physical RAM for the OS, host processes and native mappings.
    ramMiB: Math.min(ram.availableMiB, Math.floor(ram.totalMiB * 0.75)),
  }
}

function remaining(total: Capacity, used: Capacity): Capacity {
  return {
    cpuThreads: Math.max(0, total.cpuThreads - used.cpuThreads),
    ramMiB: Math.max(0, total.ramMiB - used.ramMiB),
  }
}

function positive(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Expected a positive integer resource budget.')
  return value
}

/**
 * Size a workload against measured host capacity without reserving it.
 * @param host - Live resources, including sandbox readiness for GPU placement.
 * @param workload - Trusted adapter classification.
 * @param hints - Preferred thread count, memory, cache and GPU placement.
 * @returns Host-bounded sizing except that explicit exclusive requests retain their full size for admission.
 */
export function estimateResources(host: Host, workload: WorkloadClass, hints: ResourceHints = {}): ResourceEstimate {
  const total = capacity(host)
  const share = shares[workload]
  const threads = workload === 'standard' ? 1 : Math.ceil(total.cpuThreads / share)
  const cpuThreads = Math.min(Math.max(1, total.cpuThreads), positive(hints.cpuThreads ?? Math.max(1, threads)))
  const requested = positive(hints.ramMiB ?? Math.max(1, Math.floor(total.ramMiB / share)))
  const ramMiB = requested > SHARED_RAM_LIMIT_MIB ? requested : Math.min(Math.max(1, total.ramMiB), requested)
  // GDAL interprets larger bare numbers as bytes.
  const cacheLimit = Math.min(99_999, Math.max(1, Math.floor(ramMiB / 8)))
  const gdalCacheMiB = Math.min(cacheLimit, positive(hints.gdalCacheMiB ?? cacheLimit))
  const result: ResourceEstimate = { workload, cpuThreads, ramMiB, gdalCacheMiB }
  if (hints.gpu && 'backends' in host) {
    const minVramMiB = positive(hints.minVramMiB ?? 1)
    const advice = adviseHardware(host, { workload: hints.gpu, minVramMiB })
    const backend = advice.recommendedBackend
    if (backend && backend !== 'cpu') {
      const device = host.backends[backend].devices.find(row => row.uuid === advice.gpuDeviceUuid)
      if (device) result.gpu = {
        backend, deviceUuid: device.uuid, baselineVramMiB: device.totalVramMiB - device.freeVramMiB,
        reservedVramMiB: hints.minVramMiB ?? device.freeVramMiB,
      }
    }
  }
  return result
}

function leaseDetails(json: string): object {
  const value: unknown = JSON.parse(json)
  if (typeof value !== 'object' || !value) throw new Error('Invalid resource lease details')
  return value
}

function measurements(json: string): Observation {
  const value = leaseDetails(json)
  if (Array.isArray(value)) throw new Error('Invalid resource measurements')
  const entries: [string, unknown][] = Object.entries(value)
  return Object.fromEntries(entries.map(([key, sample]) => {
    if (typeof sample !== 'number' || !Number.isFinite(sample)) throw new Error('Invalid resource measurement')
    return [key, sample]
  }))
}

function health(row: Pick<ActiveLease, 'state' | 'heartbeatAt' | 'gpuBackend' | 'ownerPid'>, cutoff: number): ActiveLease['health'] {
  if (row.state === 'quarantined') return 'quarantined'
  if (row.heartbeatAt > cutoff) return 'current'
  if (row.gpuBackend === null) {
    try {
      process.kill(row.ownerPid, 0)
    } catch (error) {
      // A missing owner cannot prove that its sandbox or container exited.
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return 'orphaned'
    }
  }
  return 'stale'
}

/** Refuse partial measurements, including mismatched UUIDs from driver prefix matching. */
function measure(probe: GpuDeviceTelemetryProbe, uuid: string) {
  try {
    const { uuid: identity, computePids, usedVramMiB, totalVramMiB, probedAt } = probe(uuid)
    if (!uuid || identity !== uuid || !Array.isArray(computePids)
      || !computePids.every(pid => Number.isSafeInteger(pid) && pid > 0)
      || !Number.isSafeInteger(totalVramMiB) || totalVramMiB <= 0
      || !Number.isSafeInteger(usedVramMiB) || usedVramMiB < 0 || usedVramMiB > totalVramMiB
      || typeof probedAt !== 'string' || !Number.isFinite(Date.parse(probedAt))) {
      return { error: 'INVALID_TELEMETRY' } as const
    }
    return { telemetry: { uuid, computePids, usedVramMiB, totalVramMiB, probedAt } }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    return { error: typeof code === 'string' ? code : 'PROBE_FAILED' } as const
  }
}

function hasGpu(lease: ActiveLease) {
  return lease.gpuDeviceUuid !== null || lease.gpuBackend !== null
}

function gpuEvidence(lease: ActiveLease, probe: GpuDeviceTelemetryProbe) {
  const { gpuDeviceUuid, gpuBaselineVramMiB: baselineVramMiB } = lease
  const result = gpuDeviceUuid ? measure(probe, gpuDeviceUuid) : { error: 'MISSING_UUID' }
  const sample = result.telemetry
  const pidsClear = sample !== undefined && sample.computePids.length === 0
  const vramRecovered = sample !== undefined && baselineVramMiB !== null && Number.isSafeInteger(baselineVramMiB)
    && baselineVramMiB >= 0 && baselineVramMiB <= sample.totalVramMiB
    && sample.usedVramMiB <= baselineVramMiB + vramToleranceMiB
  const reason = !sample ? 'GPU_TELEMETRY_FAILED' : !pidsClear ? 'GPU_COMPUTE_PIDS' : !vramRecovered ? 'GPU_VRAM_REMAINS' : null
  return { gpuDeviceUuid, baselineVramMiB, vramToleranceMiB, ...result, checkedAt: new Date().toISOString(),
    pidsClear, vramRecovered, verified: pidsClear && vramRecovered, reason }
}

/** One connection per owner. Exclusion covers only the same ledger, private to the current user by default. */
export class ResourceBroker {
  private readonly db: DatabaseSync
  private readonly connection: NonNullable<ReturnType<typeof openResourceDatabase>>

  /**
   * @param path - Absolute file path in an existing private state directory.
   * @param sample - Trusted live inventory. On exclusive requests supply executionAvailableMiB or include
   *   execution limits in ram.availableMiB. The default denies exclusive jobs outside Linux.
   * @param probe - Synchronous trusted device telemetry, defaulting to UUID-scoped nvidia-smi.
   */
  constructor(path: string, private readonly sample: (exclusive?: boolean) => Host = probeHostResources,
    private readonly probe: GpuDeviceTelemetryProbe = probeGpuDeviceTelemetry) {
    this.connection = openResourceDatabase(path, false)
    const db = this.db = this.connection.db
    try {
      db.exec('PRAGMA busy_timeout=250')
      if (process.platform === 'win32' && db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        this.connection.check('wal')
      }
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('Resource WAL unavailable')
      this.connection.check()
      db.exec(`
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS resource_leases (
          lease_generation INTEGER PRIMARY KEY AUTOINCREMENT,
          lease_id TEXT UNIQUE NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('reserved','running','settled','quarantined')),
          workload TEXT NOT NULL CHECK(workload IN (${Object.keys(shares).map(name => `'${name}'`).join(',')})),
          cpu_threads INTEGER NOT NULL CHECK(cpu_threads > 0),
          ram_mib INTEGER NOT NULL CHECK(ram_mib > 0),
          gdal_cache_mib INTEGER NOT NULL CHECK(gdal_cache_mib BETWEEN 1 AND ram_mib),
          gpu_device_uuid TEXT, gpu_backend TEXT, gpu_baseline_vram_mib INTEGER, gpu_reserved_vram_mib INTEGER,
          owner_pid INTEGER NOT NULL CHECK(owner_pid > 0), run_id TEXT,
          reserved_at INTEGER NOT NULL, started_at INTEGER, heartbeat_at INTEGER NOT NULL,
          observed_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(observed_json)), settled_at INTEGER, outcome TEXT,
          quarantine_reason TEXT, quarantine_details_json TEXT, reconcile_state TEXT, reconcile_evidence_json TEXT,
          CHECK((state='quarantined') = (reconcile_state IS 'pending')),
          CHECK(gpu_backend IS NOT NULL OR (gpu_device_uuid IS NULL AND gpu_reserved_vram_mib IS NULL))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS resource_lease_owners (
          lease_generation INTEGER PRIMARY KEY REFERENCES resource_leases(lease_generation),
          owner_pid INTEGER NOT NULL, boot_id TEXT, start_time_ticks TEXT, runtime_json TEXT,
          oci_container_id TEXT, cgroup_path TEXT, oci_engine TEXT, docker_socket TEXT,
          CHECK ((boot_id IS NULL) = (start_time_ticks IS NULL))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS exclusive_gpu_uuid ON resource_leases(gpu_device_uuid)
          WHERE gpu_device_uuid IS NOT NULL AND state <> 'settled';
        CREATE INDEX IF NOT EXISTS active_leases ON resource_leases(state) WHERE state <> 'settled';
      `)
      const targetColumns = ['oci_container_id', 'cgroup_path', 'oci_engine', 'docker_socket'] as const
      const columns = ownerColumns(db)
      if (targetColumns.some(column => !columns.has(column))) {
        this.write(() => {
          const columns = ownerColumns(db)
          for (const column of targetColumns) {
            if (!columns.has(column)) db.prepare(`ALTER TABLE resource_lease_owners ADD COLUMN ${column} TEXT`).run()
          }
        })
      }
      this.connection.check()
    } catch (error) {
      this.connection.close()
      throw error
    }
  }

  /** Close this connection. Durable leases remain charged until settled. */
  close(): void {
    this.connection.close()
  }

  private write<T>(operation: () => T): T {
    this.connection.check()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.connection.check()
      this.db.exec('COMMIT')
      this.connection.check()
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Sample host resources for a placement estimate.
   * @param workload - Adapter classification.
   * @param hints - Preferred resource sizes and placement.
   * @returns Estimate using the broker's current host observations.
   */
  estimate(workload: WorkloadClass, hints?: ResourceHints): ResourceEstimate {
    return estimateResources(this.sample(), workload, hints)
  }

  /**
   * Reserve capacity only if the entire request and any selected device are available.
   * @param estimate - Grant to admit in full against capacity sampled under the write lock.
   * @returns Durable identity and measured baseline, or a device or capacity refusal.
   */
  reserve(estimate: ResourceEstimate): (LeaseKey & { ok: true; gpuBaselineVramMiB?: number }) | ResourceDenial {
    const { workload, cpuThreads, ramMiB, gdalCacheMiB, gpu } = estimate
    return this.write(() => {
      if (gpu) {
        const lease = this.active(0).find(row => row.gpuDeviceUuid === gpu.deviceUuid)
        if (lease) return { ok: false, code: lease.state === 'quarantined' ? 'GPU_QUARANTINED' : 'GPU_BUSY',
          gpuDeviceUuid: gpu.deviceUuid, lease }
      }
      const exclusive = ramMiB > SHARED_RAM_LIMIT_MIB
      const host = this.sample(exclusive)
      const total = capacity(host)
      const used = this.db.prepare(`SELECT coalesce(sum(cpu_threads),0) AS threads, coalesce(sum(ram_mib),0) AS ram,
        coalesce(max(ram_mib),0) AS largest,
        count(*) FILTER (WHERE state='reserved') AS reserved, count(*) FILTER (WHERE state='running') AS running,
        count(*) FILTER (WHERE state='quarantined') AS quarantined
        FROM resource_leases WHERE state <> 'settled'`).get()
      if (!used || typeof used.threads !== 'number' || typeof used.ram !== 'number' || typeof used.largest !== 'number'
        || typeof used.reserved !== 'number' || typeof used.running !== 'number' || typeof used.quarantined !== 'number') {
        throw new Error('Invalid resource totals')
      }
      const available = remaining(total, { cpuThreads: used.threads, ramMiB: used.ram })
      const activeLeases = { reserved: used.reserved, running: used.running, quarantined: used.quarantined }
      const busy = { ok: false, code: 'RESOURCE_BUSY', activeLeases, requested: { cpuThreads, ramMiB }, available } as const
      if (used.largest > SHARED_RAM_LIMIT_MIB || (exclusive && used.largest > 0)) {
        return { ...busy, reason: 'RAM_EXCLUSIVE' }
      }
      if (exclusive) {
        const free = 'executionAvailableMiB' in host ? host.executionAvailableMiB : host.ram.availableMiB
        if (typeof free !== 'number' || !Number.isSafeInteger(free)) {
          return { ...busy, reason: 'RAM_UNVERIFIED' }
        }
        const headroom = Math.min(free, host.ram.availableMiB) - EXCLUSIVE_RAM_RESERVE_MIB
        available.ramMiB = Math.min(available.ramMiB, Math.max(0, headroom))
        if (ramMiB > available.ramMiB) {
          return { ...busy, reason: 'RAM_HEADROOM' }
        }
      }
      if (cpuThreads > available.cpuThreads || ramMiB > available.ramMiB) {
        return busy
      }
      let baseline: number | undefined
      if (gpu) {
        const result = measure(this.probe, gpu.deviceUuid)
        if (!result.telemetry) return { ok: false, code: 'GPU_TELEMETRY_FAILED', gpuDeviceUuid: gpu.deviceUuid, reason: result.error }
        if (result.telemetry.computePids.length) return { ok: false, code: 'GPU_IN_USE',
          gpuDeviceUuid: gpu.deviceUuid, reason: 'GPU_COMPUTE_PIDS' }
        baseline = result.telemetry.usedVramMiB
      }
      const leaseId = randomUUID()
      const now = Date.now()
      const row = this.db.prepare(`INSERT INTO resource_leases
        (lease_id,state,workload,cpu_threads,ram_mib,gdal_cache_mib,gpu_device_uuid,gpu_backend,
         gpu_baseline_vram_mib,gpu_reserved_vram_mib,owner_pid,reserved_at,heartbeat_at)
        VALUES (?,'reserved',?,?,?,?,?,?,?,?,?,?,?)`)
        .run(leaseId, workload, cpuThreads, ramMiB, gdalCacheMiB, gpu?.deviceUuid ?? null, gpu?.backend ?? null,
          baseline ?? null, gpu?.reservedVramMiB ?? null, process.pid, now, now)
      const leaseGeneration = positive(Number(row.lastInsertRowid))
      this.recordOwner(leaseGeneration, process.pid)
      return { ok: true, leaseId, leaseGeneration,
        ...baseline !== undefined ? { gpuBaselineVramMiB: baseline } : {} }
    })
  }

  private recordOwner(generation: number, pid: number, runtime?: LeaseRuntime & RuntimeTargets) {
    const start = processStart(pid)
    const isolation = runtime && { mode: runtime.mode, cgroup: runtime.cgroup }
    const dockerSocket = runtime?.dockerSocket === undefined ? undefined : canonicalDockerSocket(runtime.dockerSocket)
    if (runtime?.dockerSocket !== undefined && (runtime.ociEngine !== 'docker' || dockerSocket === undefined)) {
      throw new LeaseError('RECONCILIATION_REQUIRED')
    }
    const result = this.db.prepare(`INSERT INTO resource_lease_owners
      (lease_generation,owner_pid,boot_id,start_time_ticks,runtime_json,oci_container_id,cgroup_path,oci_engine,docker_socket)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(lease_generation) DO UPDATE SET owner_pid=excluded.owner_pid, boot_id=excluded.boot_id,
        start_time_ticks=excluded.start_time_ticks, runtime_json=excluded.runtime_json,
        oci_container_id=excluded.oci_container_id, cgroup_path=excluded.cgroup_path,
        oci_engine=excluded.oci_engine, docker_socket=excluded.docker_socket`)
      .run(generation, pid, start?.bootId ?? null, start?.startTimeTicks ?? null, isolation ? JSON.stringify(isolation) : null,
        runtime?.ociContainerId ?? null, runtime?.cgroupPath ?? null, runtime?.ociEngine ?? null, dockerSocket ?? null)
    if (result.changes !== 1) throw new LeaseError('STALE_LEASE')
  }

  private transition(id: string, generation: number, states: string, updates: string, ...values: SQLInputValue[]) {
    this.write(() => {
      const result = this.db.prepare(`UPDATE resource_leases SET ${updates}
        WHERE ${states} AND lease_id=? AND lease_generation=?`).run(...values, id, generation)
      if (result.changes !== 1) throw new LeaseError('STALE_LEASE')
    })
  }

  /**
   * Bind a reservation to its running supervisor.
   * @param id - Reserved lease ID.
   * @param generation - Generation returned by reserve.
   * @param runId - Host execution identifier.
   * @param ownerPid - Live supervisor process, defaulting to the caller.
   * @param runtime - Resolved isolation and any known recovery targets, including the OCI engine and Docker socket.
   */
  start(id: string, generation: number, runId: string, ownerPid = process.pid, runtime?: LeaseRuntime & RuntimeTargets): void {
    this.write(() => {
      const now = Date.now()
      const result = this.db.prepare(`UPDATE resource_leases SET state='running', owner_pid=?, run_id=?, started_at=?, heartbeat_at=?
        WHERE state='reserved' AND lease_id=? AND lease_generation=?`).run(positive(ownerPid), runId, now, now, id, generation)
      if (result.changes !== 1) throw new LeaseError('STALE_LEASE')
      this.recordOwner(generation, ownerPid, runtime)
    })
  }

  /**
   * Record the OCI target when a running helper identifies it before launch.
   * @param id - Running lease ID.
   * @param generation - Generation returned by reserve.
   * @param ociContainerId - Full container ID or exact launch name. An existing target must match.
   */
  bindOciContainer(id: string, generation: number, ociContainerId: string): void {
    this.write(() => {
      const result = this.db.prepare(`UPDATE resource_lease_owners SET oci_container_id=?
        WHERE (oci_container_id IS NULL OR oci_container_id=?)
          AND lease_generation IN (SELECT lease_generation FROM resource_leases
            WHERE lease_id=? AND lease_generation=? AND state='running')`).run(ociContainerId, ociContainerId, id, generation)
      if (result.changes !== 1) throw new LeaseError('STALE_LEASE')
    })
  }

  /**
   * Refresh the running lease and optionally replace its measurements.
   * @param id - Running lease ID.
   * @param generation - Generation returned by reserve.
   * @param observed - Latest measurements. Omission preserves the previous sample.
   */
  heartbeat(id: string, generation: number, observed?: Observation): void {
    this.transition(id, generation, "state='running'", 'heartbeat_at=?, observed_json=coalesce(?,observed_json)',
      Date.now(), observed ? JSON.stringify(observed) : null)
  }

  private lookup(id: string, generation: number) {
    const lease = this.active(0).find(row => row.leaseId === id && row.leaseGeneration === generation)
    if (!lease) throw new LeaseError('STALE_LEASE')
    return lease
  }

  private retain(lease: ActiveLease, reason: string, details: object, evidence?: object) {
    this.transition(lease.leaseId, lease.leaseGeneration, 'state=?',
      `state='quarantined', quarantine_reason=?, quarantine_details_json=?, reconcile_state='pending',
       reconcile_evidence_json=?`, reason, JSON.stringify(details), evidence ? JSON.stringify(evidence) : null, lease.state)
  }

  /**
   * Release a finished lease only after any required GPU cleanup checks.
   * Linux leases without a start identity require recoverResourceLease.
   * @param id - Unstarted reservation or running lease after confirmed exit.
   * @param generation - Generation returned by reserve.
   * @param outcome - Final host disposition. Elapsed time alone never authorizes settlement.
   * @returns Persisted disposition. A failed GPU check retains all capacity for explicit reconciliation.
   */
  settle(id: string, generation: number, outcome: string): 'settled' | 'quarantined' {
    const lease = this.lookup(id, generation)
    if (lease.state === 'quarantined') throw new LeaseError('STALE_LEASE')
    if (process.platform === 'linux' && !lease.ownerStart) throw new LeaseError('RECONCILIATION_REQUIRED')
    const evidence = hasGpu(lease) ? gpuEvidence(lease, this.probe) : undefined
    if (evidence?.reason) {
      this.retain(lease, evidence.reason, { outcome, ...evidence }, evidence)
      return 'quarantined'
    }
    if (evidence && outcome === 'timeout') throw new LeaseError('RECONCILIATION_REQUIRED')
    this.transition(id, generation, 'state=?',
      "state='settled', outcome=?, settled_at=?, reconcile_state=?, reconcile_evidence_json=?",
      outcome, Date.now(), evidence ? 'verified' : null, evidence ? JSON.stringify(evidence) : null, lease.state)
    return 'settled'
  }

  /**
   * Retain the full reservation while cleanup remains unconfirmed.
   * @param id - Reserved or running lease to retain.
   * @param generation - Generation returned by reserve.
   * @param reason - Stable reason for withholding capacity.
   * @param details - Diagnostic facts for the reconciler.
   */
  quarantine(id: string, generation: number, reason: string, details: object = {}): void {
    const lease = this.lookup(id, generation)
    if (lease.state === 'quarantined') throw new LeaseError('STALE_LEASE')
    const evidence = hasGpu(lease) ? { ...gpuEvidence(lease, this.probe), quarantineReason: reason, details } : undefined
    this.retain(lease, reason, details, evidence)
  }

  /**
   * Release quarantined resources after verifying cleanup. Linux legacy leases and offline
   * recovery quarantines must complete through recoverResourceLease.
   * @param id - Quarantined lease ID after operator inspection.
   * @param generation - Generation under inspection.
   * @param verify - Required for CPU leases and for uncertain outcomes, which need RecoveryEvidence
   *   including publication. GPU leases always use the broker's live device probe.
   */
  reconcile(id: string, generation: number,
    verify?: (lease: Readonly<ActiveLease>) => { verified: true; evidence: object } | undefined): void {
    const lease = this.lookup(id, generation)
    if (lease.state !== 'quarantined') throw new LeaseError('STALE_LEASE')
    if (process.platform === 'linux' && (!lease.ownerStart || lease.quarantineReason === 'OWNER_LOST')) {
      throw new LeaseError('RECONCILIATION_REQUIRED')
    }
    let evidence: object | undefined
    if (!hasGpu(lease) || uncertainOutcome(lease)) {
      const proof = verify?.(structuredClone(lease))
      if (proof?.verified !== true || !Object.keys(proof.evidence).length) throw new LeaseError('RECONCILIATION_REQUIRED')
      evidence = uncertainOutcome(lease) ? verifyRecovery(lease, proof.evidence) : proof.evidence
    }
    if (hasGpu(lease)) {
      const result = gpuEvidence(lease, this.probe)
      if (!result.verified) {
        this.transition(id, generation, "state='quarantined'", 'reconcile_evidence_json=?', JSON.stringify(result))
        throw new LeaseError('RECONCILIATION_REQUIRED')
      }
      evidence = { ...evidence, ...result }
    }
    this.transition(id, generation, "state='quarantined' AND reconcile_state='pending'",
      "state='settled', outcome='reconciled', settled_at=?, reconcile_state='verified', reconcile_evidence_json=?",
      Date.now(), JSON.stringify(evidence))
  }

  private active(cutoff: number): ActiveLease[] {
    this.connection.check()
    const leases = activeLeases(this.db, cutoff)
    this.connection.check()
    return leases
  }

  /**
   * Account for all unsettled leases, including stale and quarantined reservations.
   * @param staleAfterMs - Age threshold for diagnostics only, defaulting to one minute.
   * @returns Consistent live reservations, host capacity and remaining grants. No lease expires by age.
   */
  getBrokerSnapshot(staleAfterMs = 60_000): {
    total: Capacity
    available: Capacity
    leases: ActiveLease[]
    gpuLeases: ReturnType<typeof gpuLeaseStatus>
  } {
    const host = this.sample()
    return snapshot(host, this.active(Date.now() - staleAfterMs))
  }
}

function ownerColumns(db: DatabaseSync) {
  return new Set(db.prepare("SELECT name FROM pragma_table_info('resource_lease_owners')").all().map(row => row.name))
}

function activeLeases(db: DatabaseSync, cutoff: number): ActiveLease[] {
  const columns = ownerColumns(db)
  const owners = columns.size > 0
  const rows = db.prepare(`SELECT lease_id AS leaseId, l.lease_generation AS leaseGeneration, state, workload,
    cpu_threads AS cpuThreads, ram_mib AS ramMiB, gdal_cache_mib AS gdalCacheMiB,
    l.owner_pid AS ownerPid, run_id AS runId, heartbeat_at AS heartbeatAt, observed_json AS observedJson,
    gpu_backend AS gpuBackend, gpu_device_uuid AS gpuDeviceUuid, gpu_baseline_vram_mib AS gpuBaselineVramMiB,
    gpu_reserved_vram_mib AS gpuReservedVramMiB, quarantine_reason AS quarantineReason,
    quarantine_details_json AS detailsJson, reconcile_state AS reconcileState, reconcile_evidence_json AS evidenceJson,
    ${owners ? 'boot_id AS bootId, start_time_ticks AS startTimeTicks, runtime_json AS runtimeJson'
      : 'NULL AS bootId, NULL AS startTimeTicks, NULL AS runtimeJson'},
    ${columns.has('oci_container_id') ? 'oci_container_id' : 'NULL'} AS ociContainerId,
    ${columns.has('cgroup_path') ? 'cgroup_path' : 'NULL'} AS cgroupPath,
    ${columns.has('oci_engine') ? 'oci_engine' : 'NULL'} AS ociEngine,
    ${columns.has('docker_socket') ? 'docker_socket' : 'NULL'} AS dockerSocket
    FROM resource_leases l ${owners ? `LEFT JOIN resource_lease_owners o
      ON l.lease_generation=o.lease_generation AND l.owner_pid=o.owner_pid` : ''}
    WHERE state <> 'settled' ORDER BY l.lease_generation`).all()
  type Stored = Omit<ActiveLease, 'health' | 'observed' | 'quarantineDetails' | 'reconcileEvidence' | 'ownerStart' | 'runtime'>
  return rows.map((record) => {
    const { bootId, startTimeTicks, runtimeJson, observedJson, detailsJson, evidenceJson, ...row } = { ...record } as Stored & {
      bootId: string | null
      startTimeTicks: string | null
      runtimeJson: string | null
      observedJson: string
      detailsJson: string | null
      evidenceJson: string | null
    }
    const ownerStart = bootId === null && startTimeTicks === null ? null : startSchema.parse({ bootId, startTimeTicks })
    const runtime = runtimeJson === null ? null : runtimeSchema.parse(JSON.parse(runtimeJson))
    const quarantineDetails = detailsJson === null ? null : leaseDetails(detailsJson)
    const targets = row.quarantineReason === 'OWNER_LOST' ? recoveryTargets.parse(quarantineDetails) : undefined
    return { ...row, ownerStart, runtime, health: health(row, cutoff), observed: measurements(observedJson),
      reconcileEvidence: evidenceJson === null ? null : leaseDetails(evidenceJson),
      quarantineDetails,
      ociContainerId: row.ociContainerId ?? targets?.ociContainerId ?? null,
      ociEngine: row.ociEngine ?? targets?.ociEngine ?? null,
      dockerSocket: row.dockerSocket ?? targets?.dockerSocket ?? null,
      cgroupPath: row.cgroupPath ?? targets?.cgroupPath ?? null }
  })
}

function snapshot(host: Host, leases: ActiveLease[]) {
  const total = capacity(host)
  const gpuLeases = gpuLeaseStatus(leases, 'backends' in host ? host.backends.cuda.runnableDevices : [])
  return { total, available: leases.reduce<Capacity>(remaining, total), leases, gpuLeases }
}

/**
 * Inspect capacity and outstanding leases without initializing the ledger or changing its journal.
 * @param path - Absolute ledger path, defaulting to the configured shared ledger.
 * @param sample - Live capacity sampler. The default reads host resources without starting workers.
 * @returns The snapshot and POSIX file identities, or undefined when the database is absent.
 */
export function inspectResourceBroker(path = resourceBrokerReadPath(), sample: () => Host = probeHostResources):
  (ReturnType<typeof snapshot> & { path: string; identity: ResourceDatabaseIdentity | undefined }) | undefined {
  const connection = openResourceDatabase(path, true)
  if (!connection) return undefined
  try {
    const result = snapshot(sample(), activeLeases(connection.db, Date.now() - 60_000))
    connection.check()
    return { path, identity: connection.identity, ...result }
  } finally {
    connection.close()
  }
}

const reference = z.string().trim().min(1).max(2048)
const isolationProof = z.strictObject({
  stopped: z.literal(true), restartBlocked: z.literal(true), evidence: reference,
})
const recoveryProof = z.strictObject({
  leaseId: reference, leaseGeneration: z.int().positive(), runId: z.string().nullable(),
  runtime: runtimeSchema, runtimeEvidence: reference.optional(),
  exit: z.strictObject({ source: z.enum(['supervisor', 'process-group', 'sandbox', 'execution-log']), evidence: reference }),
  cleanup: reference,
  publication: z.strictObject({ disposition: z.enum(['published', 'not-published', 'not-applicable']), evidence: reference }).optional(),
  ...recoveryTargets.shape,
  containerAbsent: reference.optional(), cgroupEmpty: reference.optional(),
})

/** Trusted host observations. Each reference identifies independent evidence for this run. */
export type RecoveryEvidence = z.infer<typeof recoveryProof>

/** Synchronous operator checks run under the ledger lock. Unavailable observations must fail closed. */
export interface RecoveryChecks {
  /** Verify all sharing instances are stopped and restart is inhibited through commit.
   * Return the same maintenance lock reference before opening and before writing.
   */
  instances: (path: string) => z.infer<typeof isolationProof> | undefined
  /** Check actual isolation, worker exit, scratch cleanup and any uncertain publication for this lease. */
  verify: (lease: Readonly<ActiveLease>) => RecoveryEvidence | undefined
  /** Defaults to fresh UUID-scoped NVIDIA telemetry. */
  probeGpu?: GpuDeviceTelemetryProbe
}

/** One explicitly confirmed transition from a read-only inspection. Inspect again before settling. */
export interface LeaseRecovery {
  path: string
  identity: ResourceDatabaseIdentity
  lease: ActiveLease
  action: 'quarantine' | 'settle'
}

function requireStopped(leases: ActiveLease[]) {
  for (const { ownerPid, ownerStart } of leases) {
    try {
      process.kill(positive(ownerPid), 0)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') continue
      throw error
    }
    if (!ownerStart || isDeepStrictEqual(ownerStart, processStart(ownerPid))) {
      throw new LeaseError('BROKER_IN_USE')
    }
  }
}

function checkInstances(checks: RecoveryChecks, path: string) {
  const proof = isolationProof.safeParse(checks.instances(path))
  if (!proof.success) throw new LeaseError('BROKER_IN_USE')
  return proof.data
}

function uncertainOutcome(lease: ActiveLease) {
  return lease.quarantineReason === 'OUTCOME_UNKNOWN' || lease.quarantineReason === 'PUBLICATION_UNKNOWN'
}

/**
 * Check whether recovery needs an operator reference for unrecorded isolation or targets.
 * @param lease - Inspected lease and its recorded targets.
 * @param runtime - Isolation used for this recovery check.
 * @returns Whether independent runtime evidence is required.
 */
export function needsRuntimeEvidence(lease: Readonly<ActiveLease>, runtime: LeaseRuntime): boolean {
  return !lease.runtime || (!lease.ociContainerId && !lease.cgroupPath)
    || (runtime.mode === 'L1_OCI' && (!lease.ociContainerId || !lease.ociEngine
      || (lease.ociEngine === 'docker' && !lease.dockerSocket))) || (runtime.cgroup && !lease.cgroupPath)
}

/**
 * Match a candidate OCI engine and canonical endpoint against the recorded recovery target.
 * @param lease - Inspected lease whose operator quarantine must have bound a complete target.
 * @param engine - OCI engine selected for the run.
 * @param socket - Canonical local Docker socket, supplied only for Docker.
 * @returns Whether the candidate agrees with the recorded engine and endpoint.
 */
export function matchesOciRecoveryTarget(
  lease: Readonly<ActiveLease>, engine: NonNullable<ActiveLease['ociEngine']>, socket: string | undefined,
): boolean {
  const bound = lease.quarantineReason === 'OWNER_LOST'
  return (lease.ociEngine === null ? !bound : lease.ociEngine === engine)
    && (lease.dockerSocket === null ? !bound || engine !== 'docker' : lease.dockerSocket === socket)
}

function verifyRecovery(lease: ActiveLease, evidence: object | undefined) {
  const result = recoveryProof.safeParse(evidence)
  if (!result.success) throw new LeaseError('RECONCILIATION_REQUIRED')
  const proof = result.data
  const previous = lease.quarantineReason === 'OWNER_LOST' ? lease.quarantineDetails : null
  const runtime = lease.runtime ?? (previous && 'runtime' in previous ? runtimeSchema.parse(previous.runtime) : proof.runtime)
  const oci = runtime.mode === 'L1_OCI'
  const dockerSocket = proof.dockerSocket === undefined ? undefined : canonicalDockerSocket(proof.dockerSocket)
  if (proof.leaseId !== lease.leaseId || proof.leaseGeneration !== lease.leaseGeneration || proof.runId !== lease.runId
    || !isDeepStrictEqual(proof.runtime, runtime) || (needsRuntimeEvidence(lease, runtime) && !proof.runtimeEvidence)
    || (lease.ociContainerId !== null && proof.ociContainerId !== lease.ociContainerId)
    || (lease.cgroupPath !== null && proof.cgroupPath !== lease.cgroupPath)
    || oci !== Boolean(proof.ociContainerId) || oci !== Boolean(proof.containerAbsent)
    || oci !== Boolean(proof.ociEngine)
    || (proof.ociEngine === 'docker' ? dockerSocket === undefined : proof.dockerSocket !== undefined)
    || (proof.ociEngine && !matchesOciRecoveryTarget(lease, proof.ociEngine, dockerSocket))
    || runtime.cgroup !== Boolean(proof.cgroupPath) || runtime.cgroup !== Boolean(proof.cgroupEmpty)
    || (lease.quarantineReason === 'OWNER_LOST' && ((oci && !lease.ociContainerId) || (runtime.cgroup && !lease.cgroupPath)))
    || (uncertainOutcome(lease) && !proof.publication)
    || proof.exit.evidence === proof.cleanup) {
    throw new LeaseError('RECONCILIATION_REQUIRED')
  }
  return { ...proof, dockerSocket }
}

function checkFiles(path: string, expected: ResourceDatabaseIdentity) {
  const actual = resourceDatabaseIdentity(path)
  if (!actual || !isDeepStrictEqual(actual, expected)) throw new LeaseError('BROKER_FILES_CHANGED')
}

function matchingLease(leases: ActiveLease[], expected: ActiveLease) {
  const lease = leases.find(row => row.leaseId === expected.leaseId)
  // Health changes with the diagnostic cutoff and never grants authority to recover.
  if (!lease || !isDeepStrictEqual(lease, { ...expected, health: lease.health })) throw new LeaseError('STALE_LEASE')
  return lease
}

function recordRecovery(db: DatabaseSync, request: LeaseRecovery, lease: ActiveLease, evidence: object) {
  const now = Date.now()
  const json = JSON.stringify(evidence)
  const settle = request.action === 'settle'
  const updates = settle
    ? "state='settled', outcome='reconciled', settled_at=?, reconcile_state='verified', reconcile_evidence_json=?"
    : "state='quarantined', quarantine_reason='OWNER_LOST', reconcile_state='pending', quarantine_details_json=?"
  const result = db.prepare(`UPDATE resource_leases SET ${updates}
    WHERE lease_id=? AND lease_generation=? AND state=? AND owner_pid=? AND run_id IS ? AND heartbeat_at=?
      AND reconcile_state IS ? AND quarantine_reason IS ?`)
    .run(...(settle ? [now, json] : [json]), lease.leaseId, lease.leaseGeneration, lease.state, lease.ownerPid,
      lease.runId, lease.heartbeatAt, lease.reconcileState, lease.quarantineReason)
  if (result.changes !== 1) throw new LeaseError('STALE_LEASE')
  db.prepare(`CREATE TABLE IF NOT EXISTS resource_recovery_audit (
    recovery_id INTEGER PRIMARY KEY, recovered_at INTEGER NOT NULL, lease_id TEXT NOT NULL,
    lease_generation INTEGER NOT NULL, prior_state TEXT NOT NULL, next_state TEXT NOT NULL,
    files_json TEXT NOT NULL CHECK(json_valid(files_json)), lease_json TEXT NOT NULL CHECK(json_valid(lease_json)),
    evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json))
  ) STRICT`).run()
  const state = settle ? 'settled' : 'quarantined'
  const audit = db.prepare(`INSERT INTO resource_recovery_audit
    (recovered_at,lease_id,lease_generation,prior_state,next_state,files_json,lease_json,evidence_json)
    VALUES (?,?,?,?,?,?,?,?)`).run(now, lease.leaseId, lease.leaseGeneration, lease.state, state,
    JSON.stringify(request.identity), JSON.stringify(lease), json)
  if (audit.changes !== 1) throw new LeaseError('STALE_LEASE')
  return { state, recoveryId: Number(audit.lastInsertRowid) } as const
}

/**
 * Recover one Linux lease while all instances sharing the file are stopped. A running or reserved
 * lease stays charged until a separately inspected quarantine passes settlement checks.
 * Quarantine binds verified targets, including the OCI engine and Docker socket. Settlement
 * refuses different targets and operator quarantines without a complete OCI binding.
 * @param request - Inspected file and lease identities and the confirmed transition.
 * @param checks - Trusted independent host checks. PID absence and heartbeat age never suffice.
 * @returns Committed state and audit ID. Reinspect after any failure before taking further action.
 */
export function recoverResourceLease(
  request: LeaseRecovery,
  checks: RecoveryChecks,
): { state: 'quarantined' | 'settled'; recoveryId: number } {
  const confirmed = structuredClone(request)
  const { path, identity, lease: expected, action } = confirmed
  // JavaScript callers can omit the inspected file identity.
  if (process.platform !== 'linux' || !(identity as ResourceDatabaseIdentity | undefined)) {
    throw new LeaseError('BROKER_FILES_CHANGED')
  }
  if (action !== (expected.state === 'quarantined' ? 'settle' : 'quarantine')) throw new LeaseError('STALE_LEASE')
  checkFiles(path, identity)
  const initial = checkInstances(checks, path)
  const inspected = inspectResourceBroker(path)
  if (!inspected || !isDeepStrictEqual(inspected.identity, identity)) throw new LeaseError('BROKER_FILES_CHANGED')
  matchingLease(inspected.leases, expected)
  requireStopped(inspected.leases)
  checkFiles(path, identity)
  const connection = openResourceDatabase(path, false)
  const { db } = connection
  try {
    // Exclusive locking before the first WAL access excludes idle peers and blocks new admissions through close.
    if (db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode !== 'exclusive') throw new LeaseError('BROKER_IN_USE')
    checkFiles(path, identity)
    db.exec('BEGIN IMMEDIATE')
    const locked = resourceDatabaseIdentity(path)
    // SQLite may have opened a new, empty WAL while acquiring the write lock.
    const newWal = identity.wal === null && locked?.wal?.size === '0'
    if (!locked || !isDeepStrictEqual(locked.db, identity.db) || (!newWal && !isDeepStrictEqual(locked.wal, identity.wal))) {
      throw new LeaseError('BROKER_FILES_CHANGED')
    }
    const leases = activeLeases(db, 0)
    const lease = matchingLease(leases, expected)
    requireStopped(leases)
    const proof = verifyRecovery(lease, checks.verify(structuredClone(lease)))
    const gpu = hasGpu(lease) ? gpuEvidence(lease, checks.probeGpu ?? probeGpuDeviceTelemetry) : undefined
    if (action === 'settle' && gpu && !gpu.verified) throw new LeaseError('RECONCILIATION_REQUIRED')
    const instances = checkInstances(checks, path)
    if (instances.evidence !== initial.evidence) throw new LeaseError('BROKER_IN_USE')
    checkFiles(path, locked)
    const result = recordRecovery(db, confirmed, lease, { instances, ...proof, gpu })
    checkFiles(path, locked)
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) throw new LeaseError('BROKER_IN_USE')
    throw error
  } finally {
    connection.close()
  }
}
