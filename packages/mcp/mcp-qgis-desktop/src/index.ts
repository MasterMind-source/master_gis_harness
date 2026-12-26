/** Policy and routing for explicitly admitted GIS MCP connectors. */
import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { mountMcpClient, publicToolName, type Config, type McpPreRegistration, type RawMcpTool } from '@deepseek-ai/dsh-mcp-client'

import { GisPolicyError } from './errors.ts'
import { isServiceAuthorizer } from './service-policies.ts'
import { isQgisDesktopMethod, parseQgisDesktopParams } from './protocol.ts'

export { GisPolicyError, type GisPolicyCode } from './errors.ts'
export { createQgisDesktopProtocol } from './protocol.ts'
export type {
  QgisDesktopBackend, QgisDesktopMethod, QgisDesktopPolicy, QgisDesktopRequest, QgisDesktopResult,
  QgisProjectMetadata, QgisLayerMetadata, QgisLayoutMetadata, QgisStyle, QgisSelection, QgisSelectionRef,
} from './protocol.ts'
export { mountIngestion, type IngestionConfig } from './ingestion.ts'
export { postgisReadonly, geoserverPublish } from './service-policies.ts'
export { mountRoutePolicy, type RouteBinding } from './route-policy.ts'
export { ExclusiveRoutes, type RouteKey, type RouteProvider } from './routes.ts'

/** Pins and model-facing descriptions keyed by raw MCP tool name. */
export interface ConnectorPolicy {
  /** Every entry must appear in a validated inventory. */
  tools: Readonly<Record<string, {
    /** Expected SHA-256 digest of the tool schema. */
    schemaSha256: string
    /** Description exposed for this tool. */
    description: string }>>
  /** Literal server instructions require explicit permission and an exact digest. */
  instructions: {
    /** Allow the pinned instructions in the system prompt. */
    allowSystemPrompt: true
    /** Maximum bytes allowed by the deployment. */
    maxBytes: number
    /** Expected SHA-256 digest of the pinned instructions. */
    pinnedInstructionsSha256: string
  } | {
    /** Keep connector instructions out of the system prompt. */
    allowSystemPrompt: false
  }
  /** Exact resource URIs that may be listed or read. */
  resources: readonly string[]
}

/** Programmatic connector configuration. */
export interface ConnectorConfig {
  /** MCP client transport settings. */
  server: Config
  /** Admission rules applied before tool registration. */
  policy: ConnectorPolicy
  /** Route revisions keyed by raw tool name. Required for dispatch outside fixed service policies. */
  routeRevisions?: Readonly<Record<string, number>>
  /** Execution-time authorization for the approved tools. */
  execute: McpPreRegistration['execute']
}

/** Services needed by the transport and tool registry. */
export const inject = ['tools']

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => JSON.stringify(key) + ':' + canonicalJson(child)).join(',') + '}'
}

/**
 * Compute a pin over raw input and output schemas before any model projection.
 * @param tool Raw tool definition from the SDK or reviewed inventory.
 * @returns SHA-256 of canonical JSON, using null for an absent output schema.
 */
export function schemaPin(tool: Pick<RawMcpTool, 'inputSchema' | 'outputSchema'>): string {
  return sha256(canonicalJson({ inputSchema: tool.inputSchema, outputSchema: tool.outputSchema ?? null }))
}

/**
 * Create a pre-registration policy with an immutable inventory and resource allowlist.
 * @param source Reviewed connector policy.
 * @param execute Execution-time authorization for each admitted tool.
 * @returns Policy for the MCP client connection supervisor.
 */
export function createConnectorPolicy(source: ConnectorPolicy, execute: ConnectorConfig['execute']): McpPreRegistration {
  const pins = new Map(Object.entries(structuredClone(source.tools)))
  const instructions = structuredClone(source.instructions)
  const resources = new Set(source.resources)
  for (const [name, pin] of pins) {
    if (!/^[a-f0-9]{64}$/u.test(pin.schemaSha256) || !pin.description.trim() || Buffer.byteLength(pin.description) > 256) {
      throw new Error(`Invalid MCP tool pin or description for ${name}`)
    }
  }
  if (instructions.allowSystemPrompt && (!Number.isSafeInteger(instructions.maxBytes) || instructions.maxBytes < 1
    || !/^[a-f0-9]{64}$/u.test(instructions.pinnedInstructionsSha256))) throw new Error('Invalid MCP instructions policy')
  return {
    instructions(raw) {
      if (!instructions.allowSystemPrompt) return ''
      if (Buffer.byteLength(raw) > instructions.maxBytes || sha256(raw) !== instructions.pinnedInstructionsSha256) {
        throw new Error('MCP server instructions drift')
      }
      return raw
    },
    tools(raw) {
      const admitted = new Map<string, string>()
      for (const tool of raw) {
        const pin = pins.get(tool.name)
        if (!pin) continue
        if (admitted.has(tool.name)) throw new Error(`Duplicate MCP tool ${tool.name}`)
        if (schemaPin(tool) !== pin.schemaSha256) throw new Error(`MCP schema drift for ${tool.name}`)
        admitted.set(tool.name, pin.description)
      }
      if (admitted.size !== pins.size) throw new Error('MCP inventory is missing required tools')
      return admitted
    },
    allowsResource: uri => resources.has(uri),
    async execute(name, args, execution, call) {
      if (!pins.has(name)) throw new GisPolicyError('METHOD_DENIED', 'MCP tool is undeclared')
      if (isQgisDesktopMethod(name)) parseQgisDesktopParams(name, args)
      return execute(name, args, execution, call)
    },
  }
}

/**
 * Mount the QGIS Desktop MCP connector under the caller's Cordis lifecycle.
 * A Session Agent mount appears as `qgis-desktop-mcp` in MCP status. Studio
 * project and desktop-stream lifecycles belong to the QGIS Studio service.
 * @param ctx Connector plugin context.
 * @param config Server settings, reviewed pins, and execution authorizer.
 * @returns Readiness of the policy-validated connection.
 */
export async function apply(ctx: Context, config: ConnectorConfig): Promise<void> {
  const revisions = new Map(Object.entries(config.routeRevisions ?? {}))
  const server = structuredClone(config.server)
  if (server.transport !== 'stdio') {
    throw new GisPolicyError('ENDPOINT_DENIED', 'Use an explicitly configured stdio MCP endpoint')
  }
  if (!isAbsolute(server.command) || !isAbsolute(server.cwd) || resolve(server.cwd) !== server.cwd) {
    throw new GisPolicyError('ENDPOINT_DENIED', 'Configure an MCP executable and working directory')
  }
  const { execute } = config
  const serviceAuthorized = config.routeRevisions === undefined && isServiceAuthorizer(execute)
  const connector = createConnectorPolicy(config.policy, (name, args, execution, call) => {
    const dispatch = () => execute(name, args, execution, call)
    if (serviceAuthorized) return dispatch()
    const policy = ctx.get('gisRoutePolicy')
    const sessionId = execution.agent?.session.id
    const revision = revisions.get(name)
    const toolName = publicToolName(server.serverName, name)
    if (!policy || sessionId === undefined || !Number.isSafeInteger(revision) || revision === undefined
      || execution.name !== toolName) {
      throw new GisPolicyError('ROUTE_DENIED', 'GIS execution route denied')
    }
    return policy.execute(sessionId, toolName, revision, args, execution.callId, dispatch)
  })
  const declared = new Map(Object.keys(config.policy.tools).map(name =>
    [publicToolName(server.serverName, name), serviceAuthorized || Number.isSafeInteger(revisions.get(name))]))
  let active = new Set<string>()
  let generation: number | null = null
  ctx.provide('gisMcpInventory', {
    revision(name: string) {
      const configured = declared.get(name)
      if (configured === undefined) return undefined
      return configured && active.has(name) ? generation : null
    },
  })
  const desktopConnector = {
    ...connector,
    connectorKind: 'qgis-desktop-mcp' as const,
    inventoryChanged(names: ReadonlySet<string>, revision: number | null) {
      active = new Set(names)
      generation = revision
    },
  }
  await mountMcpClient(ctx, server, desktopConnector)
}
