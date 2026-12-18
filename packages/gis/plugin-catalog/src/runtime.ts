/** Source-attributed, read-only inputs for GIS capability discovery. */
import type { CatalogEntry } from './index.ts'

/** Runtime observation with an independent availability status. */
export interface LiveSource<T> {
  readonly observedAt: number
  readonly ttlMs: number
  readonly value: T
}

/** Live observations supplied by the host for a catalog read. */
export interface RuntimeSources {
  readonly skills?: LiveSource<readonly string[]>
  readonly mcp?: LiveSource<readonly string[]>
  readonly doctor?: LiveSource<{ readonly profile: string; readonly ready: boolean }>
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
    doctor: CapabilitySource<{ readonly profile: string; readonly ready: boolean }>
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
  return {
    catalog: capabilitySource('gis-plugin-catalog', live(entries.map(({ runtime: _runtime, ...entry }) => ({
      ...entry, tools: entry.tools.map(tool => tool.name),
    }))), observedAt),
    installation: capabilitySource('Cordis Loader / PluginManager', inventoryKnown
      ? live(entries.map(({ id, runtime }) => ({ id, ...runtime }))) : undefined, observedAt),
    skills: capabilitySource('ctx.skills.snapshot', inputs.skills, sampledAt),
    mcp: capabilitySource('policy-validated MCP registry', inputs.mcp, sampledAt),
    doctor: capabilitySource('gis-doctor', inputs.doctor, sampledAt),
    tools: capabilitySource('ResolvedToolSet', live(admitted), observedAt),
  }
}
