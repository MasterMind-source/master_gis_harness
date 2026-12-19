/** Host-owned task routes and exclusive write leases. */
import { GisPolicyError } from './errors.ts'

/** Provider selected for one task capability. */
export type RouteProvider = 'native' | 'mcp'

/** Stable host task, capability, and canonical resource identity. */
export interface RouteKey {
  task: string
  capability: string
  target: string
}

/** Route authorization resolved by the host. */
export interface RouteAuthorization {
  /** Unique provider for the task capability and target. */
  provider: RouteProvider
  /** Write permission for the target. */
  write: boolean
  /** Monotonic revision used to reject stale invocations. */
  routeRevision: number
}

function identity(key: RouteKey): string {
  return JSON.stringify([key.task, key.capability, key.target])
}

/** Routes for one host, with a shared write lease per canonical target. */
export class ExclusiveRoutes {
  private readonly routes = new Map<string, RouteAuthorization>()
  private readonly busy = new Set<string>()
  private readonly unknown = new Map<string, string>()
  private readonly tokens = new Set<string>()
  private revision = 0

  /**
   * Choose a provider and replace the previous authorization.
   * @param key Trusted target identity and task.
   * @param authorization Selected provider and permission, or null to revoke.
   * @returns New route revision, including for revocation.
   */
  select(key: RouteKey, authorization: Omit<RouteAuthorization, 'routeRevision'> | null): number {
    const routeRevision = ++this.revision
    if (authorization) this.routes.set(identity(key), { ...authorization, routeRevision })
    else this.routes.delete(identity(key))
    return routeRevision
  }

  /**
   * Read the active authorization.
   * @param key Trusted target identity and task.
   * @returns Current authorization when selected.
   */
  current(key: RouteKey): Readonly<RouteAuthorization> | undefined {
    const route = this.routes.get(identity(key))
    return route && { ...route }
  }

  /**
   * Run an operation under the route selected by the host.
   * @param key Trusted task and resource identity, checked against invocation arguments by the connector.
   * @param provider Executing provider.
   * @param revision Revision captured when the invocation was admitted.
   * @param token A unique write token, or undefined for a read.
   * @param call Operation invoked at most once.
   * @returns Result if authorization is still current when the operation returns.
   */
  async execute<T>(
    key: RouteKey, provider: RouteProvider, revision: number, token: string | undefined, call: () => Promise<T>,
  ): Promise<T> {
    const authorize = () => {
      const route = this.routes.get(identity(key))
      if (route?.provider !== provider || route.routeRevision !== revision || (token !== undefined && !route.write)) {
        throw new GisPolicyError('ROUTE_DENIED', 'GIS route denied')
      }
    }
    authorize()
    if (token === undefined) {
      const result = await call()
      authorize()
      return result
    }
    if (!token || this.tokens.has(token)) throw new GisPolicyError('WRITE_TOKEN_REJECTED', 'GIS write token rejected')
    if (this.busy.has(key.target) || this.unknown.has(key.target)) throw new GisPolicyError('WRITE_BLOCKED', 'GIS target write blocked')
    this.tokens.add(token)
    this.busy.add(key.target)
    try {
      const result = await call()
      authorize()
      return result
    } catch (cause) {
      this.unknown.set(key.target, token)
      throw new GisPolicyError('UNKNOWN_OUTCOME', 'Verify the target before another write', { cause })
    } finally {
      this.busy.delete(key.target)
    }
  }

  /**
   * Clear an unknown outcome after a trusted readback confirms its terminal state.
   * @param target Canonical resource involved in the write.
   * @param token Token whose outcome was verified by the caller.
   */
  reconcile(target: string, token: string): void {
    if (this.unknown.get(target) !== token) throw new GisPolicyError('RECONCILIATION_DENIED', 'GIS reconciliation token mismatch')
    this.unknown.delete(target)
  }
}
