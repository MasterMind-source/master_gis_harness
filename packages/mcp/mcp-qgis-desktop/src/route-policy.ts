/** Bind host-selected task routes to native and MCP execution. */
import type { Context } from '@deepseek-ai/cordis'
import { GisPolicyError } from './errors.ts'
import type { ExclusiveRoutes, RouteKey, RouteProvider } from './routes.ts'

/** Operator-owned mapping between a session tool and its canonical target. */
export interface RouteBinding {
  /** The public tool name. */
  name: string
  /** The session authorized to use this binding. */
  sessionId: string
  /** The trusted task, capability and target identity. */
  key: RouteKey
  /** The provider owning the tool entry. */
  provider: RouteProvider
  /** Whether the binding mutates the resource. */
  write: boolean
  /** Confirm that tool arguments address this binding's canonical target. */
  matchesTarget(args: unknown): boolean
}

/** GIS discovery, admission, and execution decisions for routed tools. */
export interface GisRoutePolicy {
  /** Return a revision for an authorized tool, null for denial and undefined for an unmanaged tool. */
  revision(sessionId: string, name: string): number | null | undefined
  /** Verify arguments and the route revision before dispatch under the target write lease. */
  execute<T>(sessionId: string, name: string, revision: number, args: unknown, token: string, call: () => Promise<T>): Promise<T>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional Host GIS provider route policy. */
    gisRoutePolicy: GisRoutePolicy
  }
}

/**
 * Publish host-managed route decisions for concrete tool mappings.
 * @param ctx Context owning the host's route policy.
 * @param routes Shared route selection and write lease table.
 * @param mappings Trusted configuration of sessions, tools and targets.
 * @returns The registered policy for use by MCP execution callbacks.
 */
export function mountRoutePolicy(ctx: Context, routes: ExclusiveRoutes, mappings: readonly RouteBinding[]): GisRoutePolicy {
  const names = new Set<string>()
  const bindings = new Map<string, RouteBinding>()
  const identity = (session: string, name: string) => JSON.stringify([session, name])
  for (const mapping of mappings) {
    const id = identity(mapping.sessionId, mapping.name)
    if (bindings.has(id)) throw new Error('Duplicate GIS session tool route')
    names.add(mapping.name)
    bindings.set(id, { ...mapping, key: { ...mapping.key } })
  }
  const policy: GisRoutePolicy = {
    revision(sessionId, name) {
      if (!names.has(name)) return undefined
      const binding = bindings.get(identity(sessionId, name))
      if (!binding) return null
      const decision = routes.current(binding.key)
      return decision?.provider === binding.provider && (!binding.write || decision.write) ? decision.routeRevision : null
    },
    async execute(sessionId, name, revision, args, token, call) {
      const binding = bindings.get(identity(sessionId, name))
      if (!binding || !Number.isSafeInteger(revision) || policy.revision(sessionId, name) !== revision || !binding.matchesTarget(args)) {
        throw new GisPolicyError('ROUTE_DENIED', 'GIS execution route denied')
      }
      return routes.execute(binding.key, binding.provider, revision, binding.write ? token : undefined, call)
    },
  }
  ctx.provide('gisRoutePolicy', policy)
  return policy
}
