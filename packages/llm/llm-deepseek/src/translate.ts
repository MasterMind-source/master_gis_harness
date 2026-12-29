/** Translate Messages events while preserving block order and cumulative usage. */

import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, MALFORMED_TOOL_ARGS_JSON, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { object, replayState } from './replay.ts'
import { MODEL_REFUSAL } from './transport.ts'
import type { ToolNames } from './tool-names.ts'
import type { ReplayBlock } from './replay.ts'

interface Block {
  index: number
  content: Extract<ContentBlock, { type: ReplayBlock['type'] }>
  replay: ReplayBlock
  closed: boolean
  json: string
}

/** Decode a required string from provider JSON.
 * @param value - provider field.
 * @returns the validated string.
 */
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new LlmError('DeepSeek Messages expected a string field', 'MALFORMED_RESPONSE')
  return value
}

function malformed(detail: string): never {
  throw new LlmError(`DeepSeek Messages stream: ${detail}`, 'MALFORMED_RESPONSE')
}

function indexOf(event: Record<string, unknown>): number {
  if (!Number.isSafeInteger(event.index) || (event.index as number) < 0) return malformed('invalid block index')
  return event.index as number
}

function updateUsage(usage: TokenUsage, raw: unknown): void {
  const fields = object(raw)
  const keys = { input_tokens: 'inputTokens', output_tokens: 'outputTokens', cache_read_input_tokens: 'cacheReadTokens', cache_creation_input_tokens: 'cacheWriteTokens' } as const
  for (const [wire, local] of Object.entries(keys)) {
    const value = fields[wire]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${wire}`)
    usage[local] = value as number
  }
}

function usageChunk(usage: TokenUsage): StreamChunk {
  const totalTokens = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return { type: 'usage', usage: { ...usage, totalTokens } }
}

function startBlock(native: Record<string, unknown>, index: number, names: ToolNames): Block {
  let content: Block['content']
  let replay: ReplayBlock
  switch (native.type) {
    case 'text': content = { type: 'text', text: string(native.text) }; replay = { type: 'text' }; break
    case 'thinking':
      content = { type: 'reasoning', text: string(native.thinking) }
      replay = { type: 'reasoning', ...native.signature === undefined ? {} : { signature: string(native.signature) } }
      break
    case 'tool_use': {
      const name = names.decode(string(native.name))
      content = { type: 'tool-call', id: ToolCallId(string(native.id)), name, arguments: JSON.stringify(object(native.input)) }
      if (!content.id || !name) return malformed('empty tool identity')
      replay = { type: 'tool-call' }
      break
    }
    default: throw new LlmError(`DeepSeek Messages does not support response block ${String(native.type)}`, 'UNSUPPORTED_CONTENT')
  }
  return { index, content, replay, closed: false, json: '' }
}

function deltaChunk(block: Block, raw: unknown): StreamChunk | undefined {
  const delta = object(raw)
  const content = block.content
  if (delta.type === 'text_delta' && content.type === 'text') {
    const text = string(delta.text)
    content.text += text
    return { type: 'text-delta', index: block.index, text }
  }
  if (delta.type === 'thinking_delta' && content.type === 'reasoning') {
    const text = string(delta.thinking)
    content.text += text
    return { type: 'reasoning-delta', index: block.index, text }
  }
  if (delta.type === 'signature_delta' && content.type === 'reasoning') {
    block.replay.signature = (block.replay.signature ?? '') + string(delta.signature)
    return undefined
  }
  if (delta.type === 'input_json_delta' && content.type === 'tool-call') {
    const argumentsDelta = string(delta.partial_json)
    block.json += argumentsDelta
    return { type: 'tool-call-delta', index: block.index, id: content.id, argumentsDelta }
  }
  return malformed(`unsupported delta ${String(delta.type)} for ${content.type}`)
}

function stopReason(raw: unknown): FinishReason {
  switch (raw) {
    case 'end_turn': case 'stop_sequence': return { kind: 'stop' }
    case 'tool_use': return { kind: 'tool-calls' }
    case 'max_tokens': case 'length': return { kind: 'max-tokens' }
    case 'refusal': case 'content_filter': return { kind: 'error', failure: { ...MODEL_REFUSAL } }
    case 'pause_turn': return { kind: 'error', failure: {
      code: 'PAUSE_TURN', message: 'DeepSeek paused the turn. Review the partial response before continuing.',
    } }
    case 'model_context_window_exceeded': return { kind: 'error', failure: {
      code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'DeepSeek exceeded the model context window. Reduce the request size.',
    } }
    default: return { kind: 'error', failure: {
      code: 'UNKNOWN_STOP_REASON', message: 'DeepSeek returned an unsupported stop reason. Check the provider protocol.',
    } }
  }
}

// Conflicting deltas cannot turn a terminal failure into a retry or an executable tool call.
function priority(reason: FinishReason): number {
  if (reason.kind !== 'error') return reason.kind === 'max-tokens' ? 1 : 0
  switch (reason.failure.code) {
    case MODEL_REFUSAL.code: return 5
    case 'UNKNOWN_STOP_REASON': return 4
    case 'PAUSE_TURN': return 3
    default: return 2
  }
}

/** Translate decoded SSE data into the Harness stream protocol.
 * @param events - framed, decoded provider events in arrival order.
 * @param model - requested model id stored in durable replay state.
 * @param names - request mapping that admits only active tool calls before emitting a block.
 * @returns final cumulative usage before settlement. Terminal errors override tool failures.
 * @throws STREAM_CLOSED on EOF before message_stop, even after a rejected tool.
 */
export async function* translate(
  events: AsyncIterable<Record<string, unknown>>, model: string, names: ToolNames,
): AsyncGenerator<StreamChunk> {
  const blocks = new Map<number, Block>()
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  let rejectedTool: LlmError | undefined
  let started = false
  let reason: FinishReason | undefined
  let stopped = false
  try {
    for await (const event of events) {
      if (event.type === 'message_start') {
        if (started) return malformed('duplicate message_start')
        updateUsage(usage, object(event.message).usage)
        started = true
        continue
      }
      if (!['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].includes(String(event.type))) {
        // Anthropic permits additional event types.
        continue
      }
      if (!started) return malformed('event precedes message_start')
      if (event.type === 'message_stop') {
        stopped = true
        break
      }
      if (event.type === 'message_delta') {
        if (event.usage !== undefined) updateUsage(usage, event.usage)
        const raw = event.delta === undefined && event.usage !== undefined ? undefined : object(event.delta).stop_reason
        if (raw != null) {
          const candidate = stopReason(raw)
          if (!reason || priority(candidate) > priority(reason)) reason = candidate
        }
        continue
      }
      // Keep reading stop reasons and counters without inspecting rejected content.
      if (rejectedTool || reason?.kind === 'error') continue
      const wireIndex = indexOf(event)
      if (event.type === 'content_block_start') {
        if (blocks.has(wireIndex) || reason !== undefined) return malformed('block starts after settlement or repeats an index')
        const native = object(event.content_block)
        let block: Block
        try {
          block = startBlock(native, blocks.size, names)
        } catch (error) {
          if (native.type !== 'tool_use' || !(error instanceof LlmError)) throw error
          rejectedTool = error
          continue
        }
        blocks.set(wireIndex, block)
        yield { type: 'block-start', index: block.index, blockType: block.content.type }
        if (block.content.type === 'text' || block.content.type === 'reasoning') {
          if (block.content.text) yield { type: block.content.type === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text: block.content.text }
        } else {
          yield { type: 'tool-call-delta', index: block.index, id: block.content.id, name: block.content.name, argumentsDelta: '' }
        }
      } else {
        const block = blocks.get(wireIndex)
        if (block === undefined || block.closed) return malformed('delta/stop without an open block')
        if (event.type === 'content_block_delta') {
          let chunk: StreamChunk | undefined
          try {
            chunk = deltaChunk(block, event.delta)
          } catch (error) {
            if (block.content.type !== 'tool-call' || !(error instanceof LlmError)) throw error
            rejectedTool = error
            continue
          }
          if (chunk !== undefined) yield chunk
        } else {
          block.closed = true
          if (block.content.type === 'tool-call' && block.json.length > 0) block.content.arguments = block.json
          yield { type: 'block-end', index: block.index, block: { ...block.content } }
        }
      }
    }
  } catch (error) {
    // An in-band error frame terminates the SSE parser independently of message_stop.
    if (!(error instanceof LlmError) || error.code !== MODEL_REFUSAL.code) throw error
    if (started) yield usageChunk(usage)
    yield { type: 'finish', reason: { kind: 'error', failure: error.failure } }
    return
  }
  // Rejected tools retain partial counters even if the provider closes early.
  if (stopped || rejectedTool) yield usageChunk(usage)
  if (!stopped) throw new LlmError('DeepSeek Messages stream ended before message_stop', 'STREAM_CLOSED')
  if (reason?.kind === 'error') {
    yield { type: 'finish', reason }
    return
  }
  if (rejectedTool) throw rejectedTool
  if (reason === undefined || [...blocks.values()].some(block => !block.closed)) return malformed('message_stop without settled blocks and stop reason')
  if (blocks.size === 0 && reason.kind === 'stop') throw new LlmError('DeepSeek Messages returned no content', 'EMPTY_RESPONSE')
  // Truncated tool JSON is retained in the stream, then pruned by the shared assembler.
  if (reason.kind !== 'max-tokens') {
    for (const { content } of blocks.values()) {
      if (content.type !== 'tool-call') continue
      let parsed: unknown
      try { parsed = JSON.parse(content.arguments) } catch (cause) {
        throw new LlmError('DeepSeek Messages stream: tool input is invalid JSON', MALFORMED_TOOL_ARGS_JSON, { cause })
      }
      object(parsed)
    }
  }
  yield { type: 'finish', reason, replayState: replayState(model, [...blocks.values()].map(block => block.replay)) }
}
