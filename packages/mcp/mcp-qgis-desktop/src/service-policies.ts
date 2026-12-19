/** Separate admissions for PostGIS reads and GeoServer publication. */
import type { ConnectorConfig, ConnectorPolicy } from './index.ts'
import { GisPolicyError } from './errors.ts'
import type { ExclusiveRoutes, RouteKey } from './routes.ts'

const serviceAdmission = Symbol('GIS service admission')

/** Check whether the execution authorizer comes from a fixed service policy.
 * @param execute - Configured authorizer.
 * @returns Whether it enforces its own method and resource admission.
 */
export function isServiceAuthorizer(execute: ConnectorConfig['execute']): boolean {
  return Object.hasOwn(execute, serviceAdmission)
}

/** Accepted tool admissions for PostGIS. */
export type PostgisTools = Pick<ConnectorPolicy['tools'], 'list_layers' | 'describe_layer' | 'read_features'>

/**
 * Build a PostGIS policy with fixed read operations and no SQL-bearing inputs.
 * @param tools Pins and descriptions for the three approved reads.
 * @returns Connector policy and execution authorizer.
 */
export function postgisReadonly(tools: PostgisTools): Pick<ConnectorConfig, 'policy' | 'execute'> {
  return {
    policy: { tools: { list_layers: tools.list_layers, describe_layer: tools.describe_layer, read_features: tools.read_features },
      instructions: { allowSystemPrompt: false }, resources: [] },
    execute: Object.assign(async function <T>(name: string, args: Record<string, unknown>,
      _execution: Parameters<ConnectorConfig['execute']>[2], call: () => Promise<T>): Promise<T> {
      if (name === 'list_layers' && Object.keys(args).length === 0) return call()
      if ((name === 'describe_layer' || name === 'read_features') && Object.keys(args).length === 1 &&
        typeof args.layer === 'string' && /^[A-Za-z_][A-Za-z0-9_.]{0,120}$/u.test(args.layer)) return call()
      throw new GisPolicyError('POSTGIS_READ_ONLY', 'Only declared layer reads are allowed')
    }, { [serviceAdmission]: true }),
  }
}

/**
 * Build a GeoServer publication policy tied to an explicitly authorized layer and revision.
 * @param tool Reviewed pin and description for the fixed publish operation.
 * @param routes Host-owned route and write token registry.
 * @param key Task, capability and authorized GeoServer layer identity.
 * @param revision Explicit route selection revision.
 * @returns Connector policy and execution authorizer.
 */
export function geoserverPublish(
  tool: ConnectorPolicy['tools'][string], routes: ExclusiveRoutes, key: RouteKey, revision: number,
): Pick<ConnectorConfig, 'policy' | 'execute'> {
  const target = { ...key }
  return {
    policy: { tools: { publish_layer: tool }, instructions: { allowSystemPrompt: false }, resources: [] },
    execute: Object.assign(async function <T>(name: string, args: Record<string, unknown>,
      _execution: Parameters<ConnectorConfig['execute']>[2], call: () => Promise<T>): Promise<T> {
      if (name !== 'publish_layer' || Object.keys(args).length !== 2 || args.target !== target.target || typeof args.idempotencyKey !== 'string'
        || !/^[A-Za-z0-9_-]{16,128}$/u.test(args.idempotencyKey)) throw new GisPolicyError('GEOSERVER_PUBLISH_DENIED', 'Publish requires the approved target and write token')
      return routes.execute(target, 'mcp', revision, args.idempotencyKey, call)
    }, { [serviceAdmission]: true }),
  }
}
