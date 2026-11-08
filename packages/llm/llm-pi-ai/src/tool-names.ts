/** Request-local wire names; native Tool IDs and durable history never change. */
import { createHash } from 'node:crypto'
import type { Context, Tool } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * Encode every name, including already legal names, so lookalike native IDs
 * cannot collide with escaped IDs. Check the entire context before dispatch;
 * never resolve a collision by silently routing to another tool.
 * @param context - freshly projected provider context, never durable history.
 * @param declarations - complete native tool list, including deferred tools.
 * @returns copied wire context and a decoder limited to this call's declarations.
 */
export function encodeToolNames(context: Context, declarations: readonly { name: string }[]): {
  context: Context
  decode: (wireName: string) => string
} {
  const forward = new Map<string, string>()
  const reverse = new Map<string, string>()
  const declared = new Set<string>()
  const encode = (name: string): string => {
    const existing = forward.get(name)
    if (existing !== undefined) return existing
    const wire = `h_${createHash('sha256').update(name).digest('hex').slice(0, 60)}`
    if (reverse.has(wire) && reverse.get(wire) !== name) {
      throw new LlmError('pi-ai tool wire-name collision; request was not sent', 'INVALID_REQUEST')
    }
    forward.set(name, wire)
    reverse.set(wire, name)
    return wire
  }
  for (const tool of declarations) {
    if (declared.has(tool.name)) throw new LlmError('pi-ai duplicate tool declarations; request was not sent', 'INVALID_REQUEST')
    declared.add(tool.name)
    encode(tool.name)
  }
  const tool = (value: Tool): Tool => ({ ...value, name: encode(value.name) })
  const messages = context.messages.map((message) => {
    switch (message.role) {
      case 'assistant': return { ...message, content: message.content.map(block => block.type === 'toolCall' ? { ...block, name: encode(block.name) } : block) }
      case 'toolResult': return { ...message, toolName: encode(message.toolName) }
      case 'system': return {
        ...message,
        ...message.toolsAdded === undefined ? {} : { toolsAdded: message.toolsAdded.map(tool) },
        ...message.toolsRemoved === undefined ? {} : {
          toolsRemoved: message.toolsRemoved.map(value => ({ ...value, name: encode(value.name) })),
        },
      }
      default: return message
    }
  })
  return {
    context: { ...context, messages, ...context.tools === undefined ? {} : { tools: context.tools.map(tool) } },
    decode: (wireName) => {
      const native = reverse.get(wireName)
      if (native === undefined || !declared.has(native)) {
        throw new LlmError('pi-ai returned an unknown or undeclared tool wire name', 'MALFORMED_RESPONSE')
      }
      return native
    },
  }
}
