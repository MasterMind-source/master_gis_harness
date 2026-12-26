/** Source-attributed, read-only inputs for GIS capability discovery. */
import type { CatalogEntry } from './index.ts'

/** Runtime observation with an independent availability status. */
export interface LiveSource<T> {
  readonly observedAt: number
  readonly ttlMs: number
  readonly value: T
}

type DoctorCapability = {
  readonly status: 'ready' | 'degraded' | 'blocked'
  readonly reasonCode: string
  readonly affectedPacks: readonly string[]
}

type DoctorReadiness = {
  readonly profile: string
  readonly ready: boolean
  readonly mode?: 'native' | 'oci'
  /** Present for capability-tiered observations. Legacy reports supply only profile readiness. */
  readonly capabilities?: Readonly<Record<
    'core_vector_table' | 'qgis_cartography' | 'geoai_cpu' | 'geoai_gpu' | 'oci_sandbox' | 'dev_authoring',
    DoctorCapability
  >>
}

/** Live observations supplied by the host for a catalog read. */
export interface RuntimeSources {
  readonly skills?: LiveSource<readonly string[]>
  readonly mcp?: LiveSource<readonly string[]>
  /** Profile readiness and, when available, the sanitized Doctor tiers. */
  readonly doctor?: LiveSource<DoctorReadiness>
}

/** Origin and freshness of a capability observation. */
export type CapabilitySourceMetadata = {
  source: string
  freshness: 'fresh' | 'expired' | 'unknown'
  observedAt: number | null
  ttlMs: number | null
}

type CapabilitySource<T> = CapabilitySourceMetadata & { value: T | null }

/** Catalog entries combined with current host and tool observations. */
export interface RuntimeAggregate {
  catalogVersion: string
  sources: {
    catalog: CapabilitySource<readonly (Omit<CatalogEntry, 'runtime' | 'tools'> & { tools: string[] })[]>
    installation: CapabilitySource<readonly (Pick<CatalogEntry, 'id'> & CatalogEntry['runtime'])[]>
    skills: CapabilitySource<readonly string[]>
    mcp: CapabilitySource<readonly string[]>
    doctor: CapabilitySource<DoctorReadiness>
    tools: CapabilitySource<readonly string[]>
  }
}

function capabilitySource<T>(source: string, input: LiveSource<T> | undefined, now: number): CapabilitySource<T> {
  if (!input || !Number.isSafeInteger(input.observedAt) || input.observedAt < 0
    || input.observedAt > now || !Number.isSafeInteger(input.ttlMs) || input.ttlMs < 0) {
    return { source, freshness: 'unknown' as const, observedAt: null, ttlMs: null, value: null }
  }
  const { observedAt, ttlMs, value } = input
  const fresh = now - observedAt <= ttlMs
  return { source, freshness: fresh ? 'fresh' as const : 'expired' as const,
    observedAt, ttlMs, value: fresh ? value : null }
}

export function aggregateSources(entries: readonly CatalogEntry[], inventoryKnown: boolean,
  admitted: readonly string[], inputs: RuntimeSources, observedAt: number, sampledAt: number): RuntimeAggregate['sources'] {
  const live = <T>(value: T) => ({ observedAt, ttlMs: 0, value })
  const doctor = capabilitySource('gis-doctor', inputs.doctor, sampledAt)
  const backend = doctor.value
  const tiers = backend?.capabilities
  if (backend && tiers) {
    doctor.value = { ...backend, ready: backend.ready && tiers.core_vector_table.status === 'ready'
      && (backend.mode !== 'oci' || tiers.oci_sandbox.status === 'ready') }
  }
  return {
    catalog: capabilitySource('gis-plugin-catalog', live(entries.map(({ runtime: _runtime, ...entry }) => ({
      ...entry, tools: entry.tools.map(tool => tool.name),
    }))), observedAt),
    installation: capabilitySource('Cordis Loader / PluginManager', inventoryKnown
      ? live(entries.map(({ id, runtime }) => ({ id, ...runtime }))) : undefined, observedAt),
    skills: capabilitySource('ctx.skills.snapshot', inputs.skills, sampledAt),
    mcp: capabilitySource('policy-validated MCP registry', inputs.mcp, sampledAt),
    doctor,
    tools: capabilitySource('ResolvedToolSet', live(admitted), observedAt),
  }
}
