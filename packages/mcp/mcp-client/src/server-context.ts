/**
 * Publish connection-owned MCP resources and literal server instructions.
 *
 * @module @deepseek-ai/dsh-mcp-client
 */

import type { Context } from '@deepseek-ai/cordis'
import type { McpResourceProvider } from '@deepseek-ai/dsh-mcp-resources'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

type McpSession = NonNullable<ToolExecution['agent']>['session']

/** MCP connector surface represented by a live status entry. */
export type McpConnectorKind = 'mcp' | 'qgis-desktop-mcp'

/** Phase of the current transport generation or its next retry. */
export type McpConnectorState = 'connecting' | 'connected' | 'backoff' | 'draining' | 'disconnected' | 'failed'

/** Fixed diagnostics exposed through the connector status and control service. */
export type McpConnectorErrorCode = 'MCP_CONNECT_FAILED' | 'MCP_SYNC_FAILED' | 'MCP_CONNECTION_LOST'
  | 'MCP_DRAIN_TIMEOUT' | 'MCP_CLOSE_UNCONFIRMED' | 'MCP_CONNECTOR_UNAVAILABLE'

/** A connector control failure whose code and message are safe for status consumers. */
export class McpConnectorError extends Error {
  constructor(readonly code: McpConnectorErrorCode) {
    super(code)
  }
}

/** Detached status containing only local identity, lifecycle, and policy metadata. */
export interface McpConnectorStatus {
  readonly connectorId: `mcp:${string}`
  readonly serverName: string
  readonly kind: McpConnectorKind
  readonly state: McpConnectorState
  readonly generation: number
  readonly policy: Readonly<{
    transport: 'stdio' | 'streamable-http'
    automaticReconnect: boolean
    inventory: 'pinned' | 'server-advertised'
    resources: 'allowlist' | 'server-advertised'
  }>
  readonly registeredToolCount: number
  readonly errorCode: McpConnectorErrorCode | null
}

/** Controlled change to a session-owned connection. */
export type McpConnectorAction = 'reconnect' | 'disconnect'

/** Host-side management of connectors mounted in the exact session's Agent scope. */
export interface McpConnectorService {
  /**
   * Read detached connector statuses from the live Session object.
   * @param session - Authorized live Session.
   * @returns The session's connectors, or an empty array when no connector is owned by it.
   */
  readStatus(session: McpSession): readonly McpConnectorStatus[]
  /**
   * Drain and close the old generation before applying the requested state.
   * @param session - Authorized live Session that owns the connector.
   * @param connectorId - Connector identifier returned by {@link readStatus}.
   * @param action - Reconnect with a fresh generation or keep the connector disconnected.
   * @returns The state reached by this action. Rejects with a fixed diagnostic on failure.
   */
  setConnectorState(session: McpSession, connectorId: string, action: McpConnectorAction): Promise<McpConnectorStatus>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpConnectors: McpConnectorService
  }
}

interface ManagedConnector {
  status(): McpConnectorStatus
  setState(action: McpConnectorAction): Promise<McpConnectorStatus>
}

class ConnectorRegistry implements McpConnectorService {
  private readonly sessions = new Map<object, Map<string, ManagedConnector>>()

  register(session: object, connector: ManagedConnector): () => void {
    const id = connector.status().connectorId
    let entries = this.sessions.get(session)
    if (!entries) {
      entries = new Map()
      this.sessions.set(session, entries)
    }
    if (entries.has(id)) throw new Error('Duplicate MCP connector in this session')
    entries.set(id, connector)
    return () => {
      entries.delete(id)
      if (entries.size === 0) this.sessions.delete(session)
    }
  }

  readStatus(session: McpSession): readonly McpConnectorStatus[] {
    const entries = this.sessions.get(session)
    return Object.freeze(Array.from(entries?.values() ?? [], connector => connector.status()))
  }

  async setConnectorState(session: McpSession, connectorId: string, action: McpConnectorAction): Promise<McpConnectorStatus> {
    const connector = this.sessions.get(session)?.get(connectorId)
    if (!connector) throw new McpConnectorError('MCP_CONNECTOR_UNAVAILABLE')
    return connector.setState(action)
  }
}

/**
 * Resolve the live Session identity bound to this connector's registration scope.
 * @param ctx - Connector mount context.
 * @returns The Session identity, or undefined for a shared or preset-scoped connector.
 */
export function connectorSessionOf(ctx: Context): object | undefined {
  const scope = scopeOf(ctx)
  if (scope === undefined || !('session' in scope)) return undefined
  return typeof scope.session === 'object' && scope.session !== null ? scope.session : undefined
}

/**
 * Register a managed connector under the Session bound to its Agent scope.
 * Shared and preset-scoped connections have no session owner.
 * @param ctx - Connector mount context.
 * @param connector - Connection-owned status and lifecycle operations.
 */
export function registerConnector(ctx: Context, connector: ManagedConnector): void {
  const session = connectorSessionOf(ctx)
  if (session === undefined) return
  const root = ctx.root
  const existing = root.get('mcpConnectors')
  if (existing !== undefined && !(existing instanceof ConnectorRegistry)) {
    throw new Error('The MCP connector service already has a provider')
  }
  const registry = existing ?? new ConnectorRegistry()
  if (existing === undefined) root.provide('mcpConnectors', registry)
  ctx.effect(() => registry.register(session, connector), 'mcp-client.connector')
}

/** Connection-owned values used by the resource and prompt consumers. */
export interface ServerContext {
  /** Resource access through the current connection generation. */
  resources: McpResourceProvider
  /**
   * Read the last successfully connected server's attributed instructions.
   * @returns literal prompt text, or an empty string when no server instructions are active.
   */
  instructions(): string
}

/**
 * Contribute server context to the services enabled by this composition.
 * @param ctx - server plugin's registration scope and effect owner.
 * @param server - configured server identity.
 * @param connection - live resource operations and successful instruction snapshot.
 */
export function registerServerContext(ctx: Context, server: string, connection: ServerContext): void {
  ctx.inject(['mcpResources'], (inner) => {
    inner.mcpResources.register(server, connection.resources)
  })
  ctx.inject(['systemPrompt'], (inner) => {
    inner.systemPrompt.section({
      name: `mcp:${server}`,
      order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
      interpolate: false,
      text: () => connection.instructions(),
    })
  })
}
