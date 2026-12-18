/** Policy and routing for explicitly admitted GIS MCP connectors. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { mountMcpClient, publicToolName, type Config, type McpPreRegistration, type RawMcpTool } from '@deepseek-ai/dsh-mcp-client'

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
  /** Optional routed tool revisions issued during task admission and keyed by raw tool name. */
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
    execute,
  }
}

/**
 * Mount the connector under the caller's Cordis lifecycle.
 * @param ctx Connector plugin context.
 * @param config Server settings, reviewed pins, and execution authorizer.
 * @returns Readiness of the policy-validated connection.
 */
export async function apply(ctx: Context, config: ConnectorConfig): Promise<void> {
  const revisions = config.routeRevisions && new Map(Object.entries(config.routeRevisions))
  const connector = createConnectorPolicy(config.policy, (name, args, execution, call) => {
    const dispatch = () => config.execute(name, args, execution, call)
    if (!revisions) return dispatch()
    const policy = ctx.get('gisRoutePolicy')
    const sessionId = execution.agent?.session.id
    const revision = revisions.get(name)
    if (!policy || sessionId === undefined || revision === undefined) throw new Error('GIS execution route denied')
    return policy.execute(sessionId, execution.name, revision, args, execution.callId, dispatch)
  })
  const declared = new Set(Object.keys(config.policy.tools).map(name => publicToolName(config.server.serverName, name)))
  let active = new Set<string>()
  let generation: number | null = null
  ctx.provide('gisMcpInventory', {
    revision: (name: string) => declared.has(name) ? active.has(name) ? generation : null : undefined,
  })
  await mountMcpClient(ctx, config.server, {
    ...connector,
    inventoryChanged(names, revision) {
      active = new Set(names)
      generation = revision
    },
  })
}
