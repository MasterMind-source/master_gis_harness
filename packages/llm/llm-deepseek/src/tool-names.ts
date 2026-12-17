/** Request-local names for DeepSeek Messages declarations, projected history and streamed calls. */

import { hash } from 'node:crypto'
import { LlmError, UNKNOWN_OR_INACTIVE_TOOL } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

function wireName(name: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/u.test(name) && !name.startsWith('dshx_')) return name
  // Reserve 38 of the local 64 characters for the prefix, separator and digest.
  const hint = name.replace(/[^A-Za-z0-9_-]+/gu, '_').slice(0, 26)
  return `dshx_${hint}_${hash('sha256', name, 'hex').slice(0, 32)}`
}

/** Historical references remain encodable after the corresponding tool becomes inactive. */
export class ToolNames {
  private readonly forward = new Map<string, string>()
  private readonly reverse = new Map<string, string>()
  private readonly active = new Set<string>()

  constructor(tools: GenerateOptions['tools'], messages: readonly RequestMessage[]) {
    for (const tool of tools ?? []) {
      if (this.forward.has(tool.name)) throw new LlmError('DeepSeek Messages duplicate tool declaration', 'INVALID_REQUEST')
      this.include(tool.name)
      if (tool.deferLoading !== true) this.active.add(tool.name)
    }
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'tool-call') this.include(block.name)
        if (block.type !== 'tool-addition' && block.type !== 'tool-removal') continue
        this.include(block.toolName)
        if (message.role !== 'developer') continue
        if (block.type === 'tool-addition') this.active.add(block.toolName)
        else this.active.delete(block.toolName)
      }
    }
  }

  private include(name: string): void {
    if (this.forward.has(name)) return
    const wire = wireName(name)
    // A canonical name must not impersonate another tool's encoded name in either order.
    if (this.reverse.has(wire) || this.reverse.has(name) || this.forward.has(wire)) {
      throw new LlmError('DeepSeek Messages tool names collide after encoding', 'INVALID_REQUEST')
    }
    this.forward.set(name, wire)
    this.reverse.set(wire, name)
  }

  /** Look up a name validated before any Files operation.
   * @param name - canonical declaration or historical reference.
   * @returns its precomputed Messages name.
   */
  encode(name: string): string {
    const wire = this.forward.get(name)
    if (wire === undefined) throw new LlmError('DeepSeek Messages tool name missing from request mapping', 'INVALID_REQUEST')
    return wire
  }

  /** Admit a response only if the projected history leaves the tool active.
   * @param wire - name received in a tool_use block.
   * @returns the active canonical name.
   * @throws UNKNOWN_OR_INACTIVE_TOOL for an unknown or inactive tool.
   */
  decode(wire: string): string {
    const name = this.reverse.get(wire)
    if (name === undefined || !this.active.has(name)) {
      throw new LlmError('DeepSeek Messages returned an unknown or inactive tool', UNKNOWN_OR_INACTIVE_TOOL)
    }
    return name
  }
}
