/** Opt-in validation for one MCP server connection. */
import type { Client } from '@modelcontextprotocol/client'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/** Raw tool as returned by the MCP SDK before projection. */
export type RawMcpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number]

/** Policy supplied by a programmatic connector mounting the MCP client. */
export interface McpPreRegistration {
  /** Validate instructions and return the text permitted in the system prompt. */
  instructions(raw: string): string
  /** Validate the whole inventory and return descriptions for admitted tools. */
  tools(raw: readonly RawMcpTool[]): ReadonlyMap<string, string>
  /** Authorize a resource URI for listing and reading. */
  allowsResource(uri: string): boolean
  /** Observe the names and revision while one validated inventory is active. */
  inventoryChanged?(names: ReadonlySet<string>, revision: number | null): void
  /** Wrap the wire call with execution-time authorization. */
  execute<T>(rawName: string, args: Record<string, unknown>, execution: ToolExecution, call: () => Promise<T>): Promise<T>
}
