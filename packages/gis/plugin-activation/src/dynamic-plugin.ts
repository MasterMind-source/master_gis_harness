/// <reference lib="esnext.disposable" />
/** Prepare a Cordis child without publishing its tools into the Agent's live registry. */
import type { Context, Fiber, FiberState, Plugin } from '@deepseek-ai/cordis'
import { leakedServices } from '@deepseek-ai/dsh-agent-preset-registry'
import type { GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { ToolDefinition, ToolRegistrationOptions } from '@deepseek-ai/dsh-tools'
import { ActivationError } from './contract.ts'

/** Cordis erases its const enum, so check the runtime value against the member type at compile time. */
export const FIBER_ACTIVE: FiberState.ACTIVE = 2

interface Registration {
  definition: ToolDefinition
  options: ToolRegistrationOptions
  live?: ToolDefinition
  remove?: () => void
}

/** Private services available to the trusted Host through an admitted Agent mount. */
export type GisIsolatedService = 'gisViewerDelivery' | 'gisGeoaiReview'

function isolatedService(entry: GisCatalogEntry): GisIsolatedService | undefined {
  if (!entry.requiresIsolatedMount) return
  switch (entry.id) {
    case 'gis-3d-web': return 'gisViewerDelivery'
    case 'gis-geoai-lab': return 'gisGeoaiReview'
    case 'gis-terrain-derivatives': return
    default: throw new ActivationError('INVALID_MAPPING')
  }
}

/**
 * Mount one approved entry in a private service realm under the Agent's owner.
 * @param parent - Active owner context inheriting the Agent scope.
 * @param entry - Audited library entry.
 * @param loaded - Host-resolved plugin and deployment settings.
 * @returns Buffered registrations and their joint lifetime. Startup failure releases the entire realm.
 */
export async function preparePlugin(parent: Context, entry: GisCatalogEntry, loaded: { plugin: Plugin; config?: unknown }) {
  const registrations = new Map<string, Registration>()
  const service = isolatedService(entry)
  // Cartography inherits the Host policy or owns a private fallback. Neither is exported through serviceFor.
  const provision = entry.id === 'gis-map-production' && parent.get('gisMapSemanticQa') === undefined
    ? 'gisMapSemanticQa' : service
  let realm = parent.isolate('tools')
  if (provision) realm = realm.isolate(provision)
  await using lifetime = new AsyncDisposableStack()
  let sealed = false
  function register(definition: ToolDefinition, options: ToolRegistrationOptions = {}) {
    const { name } = definition
    if (sealed || !entry.tools.includes(name) || registrations.has(name)) throw new ActivationError('INVALID_MAPPING')
    const record: Registration = { definition, options }
    registrations.set(name, record)
    return () => {
      record.remove?.()
      registrations.delete(name)
    }
  }

  lifetime.defer(realm.provide('tools', { register }))
  if (entry.requiresIsolatedMount && entry.id === 'gis-terrain-derivatives') {
    // Pin the available recovery bindings. Cordis tracks the controller and projection
    // effects on the injecting child, with the Agent's original routing key.
    for (const name of ['jobs', 'jobController', 'sessionProjections']) {
      const provider: unknown = parent.get(name)
      realm = realm.isolate(name)
      if (provider !== undefined) lifetime.defer(realm.provide(name, provider))
    }
  }
  // Refuse unexpected provisions before they can notify root consumers. The
  // subtree audit also covers services installed through nested Cordis APIs.
  const bounded = realm.extend({
    provide(this: Context, name: string, value: unknown) {
      if (name !== provision) throw new ActivationError('INVALID_MAPPING')
      return this.reflect.provide(name, value)
    },
  })
  const child: Fiber = bounded.plugin(loaded.plugin, loaded.config).ctx.fiber
  lifetime.defer(child.dispose)
  await child.await()
  sealed = true
  if (child.state !== FIBER_ACTIVE || leakedServices(parent, child).length ||
    (provision && child.ctx.get(provision) === undefined) || registrations.size !== entry.tools.length) {
    throw new ActivationError('NOT_READY')
  }
  return { child, service, registrations, lifetime: lifetime.move() }
}
