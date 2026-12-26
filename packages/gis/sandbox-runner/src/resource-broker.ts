/** Admission and fenced lease transitions shared by callers of one SQLite file, per user by default. */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
  adviseHardware, gpuLeaseStatus, openResourceDatabase, probeHostResources, type GpuBackend, type HardwareProfile,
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

/** Live leases include all reservations that still count against host capacity. */
export interface ActiveLease extends LeaseKey, Capacity {
  state: 'reserved' | 'running' | 'quarantined'
  workload: WorkloadClass
  ownerPid: number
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
  constructor(readonly code: 'STALE_LEASE' | 'RECONCILIATION_REQUIRED') {
    super(code + ' — Inspect the current resource lease and verify cleanup before release.')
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
        CREATE UNIQUE INDEX IF NOT EXISTS exclusive_gpu_uuid ON resource_leases(gpu_device_uuid)
          WHERE gpu_device_uuid IS NOT NULL AND state <> 'settled';
        CREATE INDEX IF NOT EXISTS active_leases ON resource_leases(state) WHERE state <> 'settled';
      `)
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
        coalesce(max(ram_mib),0) AS largest
        FROM resource_leases WHERE state <> 'settled'`).get()
      if (!used || typeof used.threads !== 'number' || typeof used.ram !== 'number' || typeof used.largest !== 'number') {
        throw new Error('Invalid resource totals')
      }
      const available = remaining(total, { cpuThreads: used.threads, ramMiB: used.ram })
      const requested = { cpuThreads, ramMiB }
      if (used.largest > SHARED_RAM_LIMIT_MIB || (exclusive && used.largest > 0)) {
        return { ok: false, code: 'RESOURCE_BUSY', reason: 'RAM_EXCLUSIVE', requested, available }
      }
      if (exclusive) {
        const free = 'executionAvailableMiB' in host ? host.executionAvailableMiB : host.ram.availableMiB
        if (typeof free !== 'number' || !Number.isSafeInteger(free)) {
          return { ok: false, code: 'RESOURCE_BUSY', reason: 'RAM_UNVERIFIED', requested, available }
        }
        const headroom = Math.min(free, host.ram.availableMiB) - EXCLUSIVE_RAM_RESERVE_MIB
        available.ramMiB = Math.min(available.ramMiB, Math.max(0, headroom))
        if (ramMiB > available.ramMiB) {
          return { ok: false, code: 'RESOURCE_BUSY', reason: 'RAM_HEADROOM', requested, available }
        }
      }
      if (cpuThreads > available.cpuThreads || ramMiB > available.ramMiB) {
        return { ok: false, code: 'RESOURCE_BUSY', requested, available }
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
      return { ok: true, leaseId, leaseGeneration: positive(Number(row.lastInsertRowid)),
        ...baseline !== undefined ? { gpuBaselineVramMiB: baseline } : {} }
    })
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
   * @param ownerPid - Supervisor process, defaulting to the caller.
   */
  start(id: string, generation: number, runId: string, ownerPid = process.pid): void {
    const now = Date.now()
    this.transition(id, generation, "state='reserved'",
      "state='running', owner_pid=?, run_id=?, started_at=?, heartbeat_at=?", positive(ownerPid), runId, now, now)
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
   * @param id - Unstarted reservation or running lease after confirmed exit.
   * @param generation - Generation returned by reserve.
   * @param outcome - Final host disposition. Elapsed time alone never authorizes settlement.
   * @returns Persisted disposition. A failed GPU check retains all capacity for explicit reconciliation.
   */
  settle(id: string, generation: number, outcome: string): 'settled' | 'quarantined' {
    const lease = this.lookup(id, generation)
    if (lease.state === 'quarantined') throw new LeaseError('STALE_LEASE')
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
   * Release quarantined resources after verifying cleanup.
   * @param id - Quarantined lease ID after operator inspection.
   * @param generation - Generation under inspection.
   * @param verify - Required for CPU leases. GPU leases always use the broker's live device probe.
   */
  reconcile(id: string, generation: number,
    verify?: (lease: Readonly<ActiveLease>) => { verified: true; evidence: object } | undefined): void {
    const lease = this.lookup(id, generation)
    if (lease.state !== 'quarantined') throw new LeaseError('STALE_LEASE')
    let evidence: object
    if (hasGpu(lease)) {
      const result = gpuEvidence(lease, this.probe)
      if (!result.verified) {
        this.transition(id, generation, "state='quarantined'", 'reconcile_evidence_json=?', JSON.stringify(result))
        throw new LeaseError('RECONCILIATION_REQUIRED')
      }
      evidence = result
    } else {
      const proof = verify?.(lease)
      if (proof?.verified !== true || !Object.keys(proof.evidence).length) throw new LeaseError('RECONCILIATION_REQUIRED')
      evidence = proof.evidence
    }
    this.transition(id, generation, "state='quarantined' AND reconcile_state='pending'",
      "state='settled', outcome='reconciled', settled_at=?, reconcile_state='verified', reconcile_evidence_json=?",
      Date.now(), JSON.stringify(evidence))
  }

  private active(cutoff: number): ActiveLease[] {
    this.connection.check()
    const rows = this.db.prepare(`SELECT lease_id AS leaseId, lease_generation AS leaseGeneration, state, workload,
      cpu_threads AS cpuThreads, ram_mib AS ramMiB, gdal_cache_mib AS gdalCacheMiB,
      owner_pid AS ownerPid, run_id AS runId, heartbeat_at AS heartbeatAt, observed_json AS observedJson,
      gpu_backend AS gpuBackend, gpu_device_uuid AS gpuDeviceUuid, gpu_baseline_vram_mib AS gpuBaselineVramMiB,
      gpu_reserved_vram_mib AS gpuReservedVramMiB, quarantine_reason AS quarantineReason,
      quarantine_details_json AS detailsJson, reconcile_state AS reconcileState, reconcile_evidence_json AS evidenceJson
      FROM resource_leases WHERE state <> 'settled' ORDER BY lease_generation`).all()
    this.connection.check()
    type Stored = Omit<ActiveLease, 'health' | 'observed' | 'quarantineDetails' | 'reconcileEvidence'>
    return rows.map((record) => {
      const { observedJson, detailsJson, evidenceJson, ...row } = { ...record } as Stored & {
        observedJson: string
        detailsJson: string | null
        evidenceJson: string | null
      }
      return { ...row, health: health(row, cutoff), observed: measurements(observedJson),
        reconcileEvidence: evidenceJson === null ? null : leaseDetails(evidenceJson),
        quarantineDetails: detailsJson === null ? null : leaseDetails(detailsJson) }
    })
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
    const total = capacity(host)
    const leases = this.active(Date.now() - staleAfterMs)
    const gpuLeases = gpuLeaseStatus(leases, 'backends' in host ? host.backends.cuda.runnableDevices : [])
    return { total, available: leases.reduce<Capacity>(remaining, total), leases, gpuLeases }
  }
}
